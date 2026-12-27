import { Logger } from '@nestjs/common';
import { PrismaClient, Role, type WhatsAppProvider } from '@prisma/client';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MessagesService } from 'src/messages/messages.service';
import type { WebhookEventData } from 'src/queues/queue.constants';
import { AccountProcessor } from 'src/webhooks/account.processor';
import { splitByKind } from 'src/webhooks/cloud-events';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { Cause, lostBecause, unlinked } from 'src/whatsapp-numbers/number-outages';
import { NumberOutagesService } from 'src/whatsapp-numbers/number-outages.service';
import { NumberTestsService } from 'src/whatsapp-numbers/number-tests.service';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { PhoneImportService } from 'src/whatsapp-numbers/phone-import.service';
import { QuietNumbersService } from 'src/whatsapp-numbers/quiet-numbers.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const ANN = '15550002001';
const ago = (ms: number) => new Date(Date.now() - ms);
const unix = (at: Date | number) => Math.floor(Number(at) / 1000);

databaseSuite('numbers that are connected but do not work', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up', COEXISTENCE_ENABLED: true };
  let db: PrismaClient;
  let numbers: WhatsAppNumbersService;
  let outages: NumberOutagesService;
  let tests: NumberTestsService;
  let blocks: NumberBlocksService;
  let quiet: QuietNumbersService;
  let phoneApp: PhoneAppService;
  let messages: MessagesService;
  let live: WebhookProcessor;
  let account: AccountProcessor;
  const realtime = {
    emitConversationUpdated: jest.fn(),
    emitConversationCreated: jest.fn(),
    emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(),
    emitNumberUpdated: jest.fn(),
    emitNumberAsked: jest.fn(),
    numberViewers: jest.fn().mockResolvedValue([]),
  };

  let orgId: string;
  let owner: AuthenticatedUser;
  let agent: AuthenticatedUser;
  let waba: string;
  let serial = Date.now();

  const organization = async () => (await db.organization.create({ data: { name: 'O', slug: `c${++serial}` } })).id;
  const person = async (organizationId: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `c${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `Person ${role}`, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  /** A connected number at Meta, next to the phone app unless told otherwise. */
  const add = async (more: object = {}) => {
    const id = `8${++serial}`;
    meta.onboard(waba, { id, display_phone_number: `+${id}` });
    meta.tokens.set(`t-${id}`, waba);
    const data = {
      organizationId: orgId, phoneNumberId: id, wabaId: waba, displayPhone: `+${id}`, displayName: 'Shop',
      accessToken: `t-${id}`, isConnected: true, onPhoneApp: true, linkChangedAt: ago(60 * DAY), metaCheckedAt: new Date(), ...more,
    };
    return db.whatsAppNumber.create({ data: { ...data, provider: ((more as { provider?: WhatsAppProvider }).provider ?? 'META') } });
  };
  const row = (id: string) => db.whatsAppNumber.findUniqueOrThrow({ where: { id } });
  const listed = async (viewer = owner, id?: string) => {
    const all = await outages.addTo(viewer, await numbers.list(viewer));
    return id ? all.find((n) => n.id === id)! : all[0];
  };
  const outage = async (viewer?: AuthenticatedUser, id?: string) => (await listed(viewer, id)).outage;
  const deliver = async (field: string, value: object, at = new Date()) => {
    const payload = { object: 'whatsapp_business_account', entry: [{ id: waba, time: unix(at), changes: [{ field, value }] }] };
    const event = { kind: 'meta', source: 'META', payload, receivedAt: new Date().toISOString() } as WebhookEventData;
    for (const { kind, data } of splitByKind(event)) {
      await (kind ? account : live).process({ data, attemptsMade: 0, opts: {} } as never);
    }
  };
  const on = (phoneNumberId: string, value: object) =>
    deliver('messages', { messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: phoneNumberId }, ...value });
  const inbound = (phoneNumberId: string, body = 'Hello', from = ANN, sent = new Date()) =>
    on(phoneNumberId, { messages: [{ from, id: `w${++serial}`, timestamp: String(unix(sent)), type: 'text', text: { body } }] });
  const chatId = async () => (await db.conversation.findFirstOrThrow()).id;
  const send = async (viewer = owner) => messages.send(viewer, await chatId(), { text: 'Hi', clientId: `x${++serial}` } as never);
  const asksForHealth = () => meta.calls.filter((c) => /^GET \/8\d+$/.test(c)).length;

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    env.META_GRAPH_API_URL = await meta.start();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    const chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never);
    numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    const imports = new PhoneImportService(db as never, chats, realtime as never, credentials, whatsapp);
    phoneApp = new PhoneAppService(config, db as never, numbers, imports, whatsapp, credentials);
    outages = new NumberOutagesService(db as never, realtime as never, { about: async () => new Map() } as never);
    tests = new NumberTestsService(db as never, realtime as never);
    blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    quiet = new QuietNumbersService(db as never, realtime as never);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, none, none);
    account = new AccountProcessor(db as never, phoneApp, blocks, none, { handleEvent: jest.fn() } as never);
    live = new WebhookProcessor(
      db as never, chats, new AssignmentsService(db as never, chats, realtime as never), realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, phoneApp, numbers, blocks,
      { customerWrote: jest.fn() } as never, { customerWrote: jest.fn() } as never,
      { noteStatus: () => Promise.resolve() } as never, none, none,
    );
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await meta.stop();
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    Object.assign(meta, { calls: [], broken: null, onRequest: null });
    meta.health.clear();
    Object.assign(blocks, { pausedUntil: 0 });
    await db.organization.deleteMany();
    orgId = await organization();
    owner = await person(orgId, Role.OWNER);
    agent = await person(orgId, Role.AGENT);
    waba = `7${++serial}`;
  });

  // ---------- blocks ----------

  describe('WhatsApp blocks an account', () => {
    const start = Date.now(); // the same second in the whole test
    const inDays = (days: number) => unix(start + days * DAY);
    const restrict = (type: string, expiration?: number, at?: Date) =>
      deliver('account_update', { event: 'ACCOUNT_RESTRICTION', waba_info: { waba_id: waba }, restriction_info: [{ restriction_type: type, expiration }] }, at);
    const disable = (waba_ban_state: string, at?: Date) =>
      deliver('account_update', { event: 'DISABLED_UPDATE', waba_info: { waba_id: waba }, ban_info: { waba_ban_state } }, at);
    const noAnswers = (days = 3, at?: Date) => restrict('RESTRICTED_CUSTOMER_INITIATED_MESSAGING', inDays(days), at);
    const blocked = { can_send_message: 'BLOCKED', entities: [{ entity_type: 'WABA', errors: [{ error_code: 131031 }] }] };

    it('marks all its numbers, in every workspace, and no others', async () => {
      const [one, two] = [await add(), await add({ onPhoneApp: false, metaLink: 'RECEIVING' })];
      const mine = orgId;
      orgId = await organization();
      const elsewhere = await add();
      const stranger = await person(orgId, Role.OWNER);
      const theirs = waba;
      waba = `7${++serial}`;
      const unrelated = await add();
      waba = theirs;
      orgId = mine;

      await noAnswers(3);
      for (const n of [one, two]) {
        const found = (await outage(owner, n.id))!;
        expect(found).toMatchObject({ cause: 'BLOCKED', test: null, canAsk: true });
        expect(unix(found.until!)).toBe(inDays(3));
      }
      expect((await outage(stranger, elsewhere.id))!.cause).toBe('BLOCKED');
      expect(await outage(stranger, unrelated.id)).toBeNull();
      expect((await row(one.id)).isConnected).toBe(true);
    });

    it.each(['RESTRICTED_BIZ_INITIATED_MESSAGING', 'RESTRICTED_ADD_PHONE_NUMBER_ACTION', 'RESTRICTED_WHATSAPP_BUSINESS_CALLING', 'SOMETHING_NEW'])(
      'is not what %s means: customers still get answers', async (type) => {
        await add();
        await restrict(type, inDays(3));
        expect(await outage()).toBeNull();
      });

    it('survives an event without anything in it', async () => {
      await add();
      await deliver('account_update', { event: 'ACCOUNT_RESTRICTION', waba_info: { waba_id: waba } });
      await deliver('account_update', { event: 'DISABLED_UPDATE', waba_info: { waba_id: waba } });
      expect(await outage()).toBeNull();
    });

    it('sends nothing then, and says why, but messages still arrive and nothing is missing afterwards', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      await noAnswers();
      meta.calls = [];
      await expect(send()).rejects.toThrow(/WhatsApp has blocked sending from Shop/);
      expect(meta.calls).toEqual([]);
      await inbound(n.phoneNumberId, 'Still here');
      expect(await db.message.count({ where: { direction: 'INBOUND' } })).toBe(2);
      await disable('REINSTATE', new Date(Date.now() + 1000));
      expect(await listed()).toMatchObject({ outage: null, gap: null });
      expect((await send()).status).toBe('SENT');
    });

    it('has no end when the account is disabled, and ends when it is reinstated', async () => {
      await add();
      await disable('SCHEDULE_FOR_DISABLE', ago(3 * HOUR));
      expect(await outage()).toBeNull();
      await disable('DISABLE', ago(2 * HOUR));
      expect(await outage()).toMatchObject({ cause: 'BLOCKED', until: null });
      await disable('REINSTATE', ago(HOUR));
      expect(await outage()).toBeNull();
      // The same old event once more, or one that comes late.
      await disable('DISABLE', ago(2 * HOUR));
      expect(await outage()).toBeNull();
      await disable('DISABLE', ago(MINUTE));
      await disable('REINSTATE', ago(HOUR));
      expect(await outage()).toMatchObject({ cause: 'BLOCKED' });
    });

    it('takes over a new end, and ignores a restriction that is over', async () => {
      await add();
      await noAnswers(-1);
      expect(await outage()).toBeNull();
      await noAnswers(1);
      const { id } = (await outage())!;
      await noAnswers(7);
      expect(await outage()).toMatchObject({ id });
      expect(unix((await outage())!.until!)).toBe(inDays(7));
    });

    it('has the end that Meta named last, or none, whatever order that arrives in', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      await noAnswers(1, ago(HOUR));
      await noAnswers(7, ago(2 * HOUR)); // older, and late
      const { until } = (await outage())!;
      expect(until!.getTime()).toBeLessThan(Date.now() + 2 * DAY);
      await blocks.noteRefusal(await row(n.id), 131031); // says nothing about the end
      expect((await outage())!.until).toEqual(until);
      await disable('DISABLE', ago(MINUTE));
      expect(await outage()).toMatchObject({ cause: 'BLOCKED', until: null });
      await disable('REINSTATE', ago(30 * MINUTE)); // from before that
      expect(await outage()).not.toBeNull();
    });

    it('is over at its end, and Meta is asked then whether it really is', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      await noAnswers(1);
      await db.numberOutage.updateMany({ data: { until: ago(1000) } });
      expect(await outage()).toBeNull(); // also before the next round
      expect((await send()).status).toBe('SENT');
      meta.health.set(n.phoneNumberId, blocked);
      await blocks.sweep(0);
      expect(await db.numberOutage.count({ where: { endedAt: { not: null } } })).toBe(1);
      expect(await outage()).toMatchObject({ cause: 'BLOCKED', until: null });
    });

    it('is noticed when WhatsApp refuses a message, at once or later', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      meta.broken = { path: 'messages', status: 400, code: 131031 };
      expect((await send()).status).toBe('FAILED');
      expect((await outage())!.cause).toBe('BLOCKED');

      meta.broken = null;
      await disable('REINSTATE', new Date(Date.now() + 1000));
      await db.numberOutage.deleteMany();
      const { waMessageId } = await db.message.findFirstOrThrow({ where: { id: (await send()).id } });
      const status = (code: number) => on(n.phoneNumberId, {
        statuses: [{ id: waMessageId, status: 'failed', timestamp: String(unix(Date.now())), recipient_id: ANN, errors: [{ code }] }],
      });
      await status(131026);
      expect(await outage()).toBeNull();
      await status(368);
      expect((await outage())!.cause).toBe('BLOCKED');
    });

    it('stays while the connection ends and comes back, but the worse of both is shown', async () => {
      const n = await add();
      await noAnswers();
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      expect(await outage()).toMatchObject({ cause: 'PHONE_APP', until: null });
      await numbers.setLink(await row(n.id), true, new Date());
      expect(await outage()).toBeNull();
      // Meta is asked again soon, so the block comes back.
      expect((await row(n.id)).metaCheckedAt).toBeNull();
      meta.health.set(n.phoneNumberId, blocked);
      await blocks.sweep(0);
      expect((await outage())!.cause).toBe('BLOCKED');
    });

    it('is asked about after a time in which we could not notice it', async () => {
      const n = await add();
      meta.health.set(n.phoneNumberId, blocked);
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      await disable('DISABLE');
      await numbers.setLink(await row(n.id), true, new Date());
      await blocks.sweep(0);
      expect((await outage())!.cause).toBe('BLOCKED');

      // The same while its access token was refused, and after somebody disconnected it here.
      await db.numberOutage.deleteMany();
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { metaCheckedAt: new Date() } });
      await numbers.tokenRefused(await row(n.id));
      await disable('DISABLE');
      expect((await outage())!.cause).toBe('ACCESS');
      await phoneApp.reconnect(orgId, n.id);
      await blocks.sweep(0);
      expect((await outage())!.cause).toBe('BLOCKED');
      await numbers.setLink(await row(n.id), false, new Date(), 'HERE');
      await numbers.setLink(await row(n.id), true, new Date());
      await blocks.sweep(0);
      expect((await outage())!.cause).toBe('BLOCKED');
    });

    it('is not lifted by connecting again', async () => {
      const n = await add();
      await noAnswers();
      expect(await phoneApp.reconnect(orgId, n.id)).toBe(true);
      expect((await outage())!.cause).toBe('BLOCKED');
    });

    describe('and we ask Meta', () => {
      const due = (id: string, ms = 25 * HOUR) => db.whatsAppNumber.update({ where: { id }, data: { metaCheckedAt: ago(ms) } });

      it('once a day about each number, and hourly about a blocked one', async () => {
        const n = await add();
        await due(n.id, 23 * HOUR);
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(0);
        await due(n.id);
        meta.health.set(n.phoneNumberId, blocked);
        await blocks.sweep(0);
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(1);
        expect((await outage())!.cause).toBe('BLOCKED');
        meta.health.clear();
        await due(n.id, 61 * MINUTE);
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(2);
        expect(await outage()).toBeNull();
      });

      it('never about numbers that are off, not connected, or not at Meta', async () => {
        await add({ isActive: false, metaCheckedAt: null });
        await add({ isConnected: false, metaCheckedAt: null });
        await add({ provider: 'UNOFFICIAL', onPhoneApp: false, metaCheckedAt: null });
        await blocks.sweep(0);
        expect(meta.calls).toEqual([]);
      });

      it('and a limit on new chats, or another problem, is no block', async () => {
        const n = await add({ metaCheckedAt: null });
        meta.health.set(n.phoneNumberId, { can_send_message: 'LIMITED', entities: [{ errors: [{ error_code: 141006 }] }] });
        await blocks.sweep(0);
        await due(n.id);
        meta.health.set(n.phoneNumberId, { can_send_message: 'BLOCKED', entities: [{ errors: [{ error_code: 141000 }] }] });
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(2);
        expect(await outage()).toBeNull();
      });

      it('and until its end only a clear yes lifts it', async () => {
        const n = await add();
        await noAnswers(3);
        for (const [answer, isOver] of [['LIMITED', false], ['AVAILABLE', true]] as const) {
          await due(n.id);
          meta.health.set(n.phoneNumberId, { can_send_message: answer, entities: [] });
          await blocks.sweep(0);
          expect(!(await outage())).toBe(isOver);
        }
        // Without an end nobody would know when it is over.
        await blocks.noteRefusal(await row(n.id), 368);
        await due(n.id);
        meta.health.set(n.phoneNumberId, { can_send_message: 'LIMITED', entities: [] });
        await blocks.sweep(0);
        expect(await outage()).toBeNull();
      });

      it('about the others too when Meta limits only one account', async () => {
        const limited = await add();
        waba = `7${++serial}`;
        const other = await add();
        await blocks.noteRefusal(await row(other.id), 368);
        await due(limited.id);
        await due(other.id, 2 * HOUR);
        meta.broken = { path: limited.phoneNumberId, status: 400, code: 80007 };
        await blocks.sweep(0);
        expect(await outage(owner, other.id)).toBeNull();
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(2); // the limited one again in an hour
      });

      it('a few numbers at a time, and stop for an hour when Meta limits us', async () => {
        for (let i = 0; i < 7; i++) await add({ metaCheckedAt: null });
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(5);
        meta.broken = { path: '/8', status: 429, code: 4 };
        await blocks.sweep(0);
        await blocks.sweep(0);
        expect(asksForHealth()).toBe(6);
        expect(await db.numberOutage.count()).toBe(0);
      });

      it('and without an answer nothing changes, and we ask again in an hour', async () => {
        const n = await add({ metaCheckedAt: null });
        meta.broken = { path: n.phoneNumberId, status: 500 };
        const askedOnceAnHourLater = async () => {
          const { metaCheckedAt } = await row(n.id);
          await db.whatsAppNumber.update({ where: { id: n.id }, data: { metaCheckedAt: new Date(metaCheckedAt!.getTime() - 61 * MINUTE) } });
          const before = asksForHealth();
          await blocks.sweep(0);
          await blocks.sweep(0);
          expect(asksForHealth() - before).toBe(1);
        };
        await blocks.sweep(0);
        expect(await outage()).toBeNull();
        await askedOnceAnHourLater();
        await noAnswers();
        await due(n.id);
        await blocks.sweep(0);
        await askedOnceAnHourLater();
        expect((await outage())!.cause).toBe('BLOCKED');
      });

      it('at once when an owner wants to know, but not twice', async () => {
        const n = await add({ metaCheckedAt: ago(5 * MINUTE) });
        await noAnswers();
        meta.health.set(n.phoneNumberId, blocked);
        await blocks.checkAgain(orgId, n.id);
        expect((await outage())!.cause).toBe('BLOCKED');
        await blocks.checkAgain(orgId, n.id);
        expect(asksForHealth()).toBe(1);
        meta.health.clear();
        await due(n.id, MINUTE);
        await blocks.checkAgain(orgId, n.id);
        expect(await outage()).toBeNull();
        await expect(blocks.checkAgain(await organization(), n.id)).rejects.toThrow(/not found/);
      });

      it('and an answer about a number that was connected again meanwhile counts for nothing', async () => {
        const n = await add({ metaCheckedAt: null });
        meta.health.set(n.phoneNumberId, blocked);
        meta.onRequest = async () => {
          meta.onRequest = null;
          await db.whatsAppNumber.update({ where: { id: n.id }, data: { accessToken: 'newer' } });
        };
        meta.broken = { path: n.phoneNumberId, status: 401, code: 190 };
        await blocks.sweep(0);
        expect(await db.numberOutage.count()).toBe(0);
      });
    });
  });

  // ---------- a refused token next to the phone app ----------

  describe('Meta refuses the access token of a number next to the phone app', () => {
    it('so nobody can send, but it stays connected and nothing is missing afterwards', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      meta.broken = { path: 'messages', status: 401, code: 190 };
      const failed = await send();
      expect(failed).toMatchObject({ status: 'FAILED', errorMessage: expect.stringMatching(/no longer accepts the access token/) });
      expect(await listed()).toMatchObject({ isConnected: true, outage: { cause: 'ACCESS' } });
      meta.calls = [];
      await expect(send()).rejects.toThrow(/no longer accepts the access/);
      expect(meta.calls).toEqual([]);
      await inbound(n.phoneNumberId, 'Anybody?');
      expect((await outage())!.cause).toBe('ACCESS'); // receiving says nothing about sending

      // Meta accepts the saved access after all.
      meta.broken = null;
      expect(await phoneApp.reconnect(orgId, n.id)).toBe(true);
      expect(await listed()).toMatchObject({ outage: null, gap: null });
    });

    it('is noticed by the daily question, and ends with it too', async () => {
      const n = await add({ metaCheckedAt: null });
      meta.broken = { path: n.phoneNumberId, status: 401, code: 190 };
      await blocks.sweep(0);
      expect((await outage())!.cause).toBe('ACCESS');
      meta.broken = null;
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { metaCheckedAt: ago(MINUTE) } });
      await blocks.checkAgain(orgId, n.id);
      expect(await outage()).toBeNull();
    });

    it('ends with a new signup, which brings the older chats as usual', async () => {
      const n = await add();
      await numbers.tokenRefused(await row(n.id));
      const code = meta.onboard(waba, { id: n.phoneNumberId, display_phone_number: n.displayPhone });
      await phoneApp.connect({ organizationId: orgId, userId: owner.userId, code, wabaId: waba, phoneNumberId: n.phoneNumberId });
      expect(await listed()).toMatchObject({ outage: null, gap: null, isConnected: true });
    });

    it('becomes a lost connection when Meta says that the link ended', async () => {
      const n = await add();
      await inbound(n.phoneNumberId);
      await numbers.tokenRefused(await row(n.id));
      await db.numberOutage.updateMany({ data: { startedAt: ago(5 * HOUR) } });
      meta.endAccess(waba);
      await deliver('account_update', { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba } });
      const found = (await outage())!;
      expect(found.cause).toBe('META');
      expect(Date.now() - found.since.getTime()).toBeLessThan(HOUR); // until now messages arrived
    });

    it('lets agents ask for help', async () => {
      const n = await add();
      await expect(outages.ask(agent, n.id)).rejects.toThrow(/not found/);
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: n.id, userId: agent.userId } });
      await expect(outages.ask(agent, n.id)).rejects.toThrow(/works again/);
      await numbers.tokenRefused(await row(n.id));
      await outages.ask(agent, n.id);
      expect(await outage()).toMatchObject({ cause: 'ACCESS', askedByName: 'Person AGENT' });
    });
  });

  // ---------- quiet numbers ----------

  describe('a number that is unusually quiet', () => {
    const NOW = new Date('2026-12-16T16:20:00Z');
    /** `people` customers wrote at each of these moments. */
    const wrote = async (whatsappNumberId: string, moments: Date[], people = 7, organizationId = orgId) => {
      const base = `155${++serial}`;
      for (let i = 0; i < people; i++) {
        const contact = await db.contact.create({ data: { organizationId, waId: `${base}${i}` } });
        const chat = await db.conversation.create({
          data: { organizationId, whatsappNumberId, contactId: contact.id, lastMessageAt: new Date(Math.max(...moments.map(Number))) },
        });
        await db.message.createMany({
          data: moments.map((createdAt) => ({ organizationId, conversationId: chat.id, direction: 'INBOUND' as const, text: 'x', createdAt })),
        });
      }
    };
    /** Every hour from 10:00 to 20:00 UTC on the same weekday, `weeks` back. */
    const usual = (weeks = [1, 2, 3, 4], shift = 0) =>
      weeks.flatMap((w) => Array.from({ length: 11 }, (_, h) => new Date(Date.UTC(2026, 11, 16, 10 + h, 5) - w * WEEK + shift)));
    const last = new Date('2026-12-16T14:10:00Z');
    const quietOf = async (viewer?: AuthenticatedUser) => (await listed(viewer)).quiet;

    it('is one where customers wrote at this time in each of the last four weeks', async () => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, usual());
      await quiet.sweep(NOW);
      expect(await quietOf()).toEqual({ since: last, isHidden: false });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledTimes(1);
      await quiet.sweep(NOW);
      expect(realtime.emitNumberUpdated).toHaveBeenCalledTimes(1); // nothing new
    });

    it.each([
      ['six customers', usual(), 6],
      ['three weeks', usual([1, 2, 3]), 7],
      ['a week without', usual([1, 2, 4]), 7],
      ['other hours', usual([1, 2, 3, 4], 9 * HOUR), 7],
      ['an hour that only one time zone explains', usual([1, 2, 3, 4], 6 * HOUR), 7],
    ])('is not one with %s', async (_what, moments, people) => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, moments, people);
      await quiet.sweep(NOW);
      expect(await quietOf()).toBeNull();
    });

    it('counts customers, not messages, and nothing we sent', async () => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, usual(), 6);
      const contact = await db.contact.create({ data: { organizationId: orgId, waId: '155599' } });
      const chat = await db.conversation.create({ data: { organizationId: orgId, whatsappNumberId: n.id, contactId: contact.id, lastMessageAt: NOW } });
      await db.message.createMany({
        data: usual().map((createdAt) => ({ organizationId: orgId, conversationId: chat.id, direction: 'OUTBOUND' as const, text: 'x', createdAt })),
      });
      await quiet.sweep(NOW);
      expect(await quietOf()).toBeNull();
    });

    it('stays the same when the clocks changed in one of the weeks', async () => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, [...usual([1, 2]), ...usual([3, 4], HOUR)]);
      await quiet.sweep(NOW);
      expect(await quietOf()).not.toBeNull();
    });

    it('is not one at night, in the first hour, turned off, not connected, or already marked', async () => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, usual());
      const check = async (now = NOW, data: object = {}) => {
        await db.whatsAppNumber.update({ where: { id: n.id }, data: { quietSince: null, isActive: true, isConnected: true, lastInboundAt: last, ...data } });
        await quiet.sweep(now);
        return (await row(n.id)).quietSince;
      };
      expect(await check()).toEqual(last);
      expect(await check(new Date('2026-12-16T15:00:00Z'))).toBeNull();
      expect(await check(new Date('2026-12-17T03:12:00Z'), { lastInboundAt: new Date('2026-12-16T22:00:00Z') })).toBeNull();
      expect(await check(NOW, { isActive: false })).toBeNull();
      expect(await check(NOW, { isConnected: false })).toBeNull();
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { isActive: true, isConnected: true } });
      // On a holiday, but not on the day after it.
      const hours = { timeZone: 'UTC', week: [], welcomeText: '', awayText: '', whatsappNumberId: n.id };
      const today = NOW.toISOString().slice(0, 10);
      await db.numberHours.create({ data: { ...hours, isOn: true, daysOff: [{ name: '', from: today, to: today }] } });
      expect(await check()).toBeNull();
      await db.numberHours.update({ where: { whatsappNumberId: n.id }, data: { daysOff: [{ name: '', from: '2026-01-01', to: '2026-01-02' }] } });
      expect(await check()).toEqual(last);
      await blocks.noteRefusal(await row(n.id), 131031);
      expect(await check(NOW, { quietSince: null })).toBeNull();
    });

    it('is not one because it was lost for a day, or disconnected here, and works again', async () => {
      const n = await add({ lastInboundAt: new Date(last.getTime() - 20 * HOUR) });
      await wrote(n.id, [...usual(), ...usual([1, 2, 3, 4], -DAY)]);
      const back = new Date(NOW.getTime() - 10 * MINUTE);
      const lost = await db.numberOutage.create({
        data: { organizationId: orgId, whatsappNumberId: n.id, cause: 'META', startedAt: new Date(last.getTime() - 19 * HOUR), endedAt: back },
      });
      const isQuiet = async (now = NOW) => {
        await quiet.sweep(now);
        return !!(await row(n.id)).quietSince;
      };
      expect(await isQuiet()).toBe(false);
      await db.numberOutage.delete({ where: { id: lost.id } });
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { linkChangedAt: back } });
      expect(await isQuiet()).toBe(false);
      expect(await isQuiet(new Date(NOW.getTime() + 2 * HOUR))).toBe(true); // nothing since then either
    });

    it('is not one because a QR number was disconnected here on purpose, but short breaks do not hide it', async () => {
      const n = await add({ provider: 'UNOFFICIAL', onPhoneApp: false, linkChangedAt: null, lastInboundAt: last });
      await wrote(n.id, usual());
      const isQuiet = async (now = NOW) => {
        await quiet.sweep(now);
        return !!(await row(n.id)).quietSince;
      };
      const back = new Date(NOW.getTime() - 10 * MINUTE);
      await numbers.setConnected(orgId, n.id, false, lostBecause(Cause.QR, new Date(back.getTime() - MINUTE)));
      await db.numberOutage.updateMany({ data: { startedAt: ago(MINUTE) } }); // a break is short by the real clock
      await numbers.setConnected(orgId, n.id, true, { kind: 'back', at: back, fetching: false });
      expect(await db.numberOutage.count()).toBe(0);
      expect(await isQuiet()).toBe(true);

      await numbers.setConnected(orgId, n.id, false, unlinked(null, back));
      await numbers.setConnected(orgId, n.id, true, { kind: 'back', at: back, fetching: false });
      expect(await isQuiet()).toBe(false);
      expect(await isQuiet(new Date(NOW.getTime() + 2 * HOUR))).toBe(true); // nothing since then either
    });

    it('stays one until a message arrives, also after weeks', async () => {
      const n = await add({ lastInboundAt: last });
      await wrote(n.id, usual());
      await quiet.sweep(NOW);
      await quiet.sweep(new Date(NOW.getTime() + 3 * WEEK));
      expect((await row(n.id)).quietSince).toEqual(last);
    });

    it('is a new number never, and counts only its own chats', async () => {
      await add({ lastInboundAt: null });
      const n = await add({ lastInboundAt: last });
      const other = await add({ lastInboundAt: NOW });
      await wrote(other.id, usual());
      await wrote(n.id, usual(), 3);
      await quiet.sweep(NOW);
      expect(await db.whatsAppNumber.count({ where: { quietSince: { not: null } } })).toBe(0);
    });

    it('stops being one with any message, also one that was sent long ago', async () => {
      const n = await add({ lastInboundAt: ago(2 * HOUR), quietSince: ago(2 * HOUR) });
      await inbound(n.phoneNumberId, 'late', ANN, ago(5 * HOUR));
      expect(await quietOf()).toBeNull();
    });

    it('stops being one when it is disconnected', async () => {
      const n = await add({ lastInboundAt: ago(2 * HOUR), quietSince: ago(2 * HOUR) });
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      expect(await listed()).toMatchObject({ quiet: null, outage: { cause: 'PHONE_APP' } });
    });

    it('can be hidden for the day, by one person, and is shown to those who work with it', async () => {
      const since = ago(2 * HOUR);
      const n = await add({ lastInboundAt: since, quietSince: since });
      expect(await numbers.list(agent)).toEqual([]);
      await expect(outages.hideQuiet(agent, n.id, since)).rejects.toThrow(/not found/);
      const stranger = await person(await organization(), Role.OWNER);
      await expect(outages.hideQuiet(stranger, n.id, since)).rejects.toThrow(/not found/);
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: n.id, userId: agent.userId } });

      await outages.hideQuiet(owner, n.id, since);
      expect([(await quietOf())!.isHidden, (await quietOf(agent))!.isHidden]).toEqual([true, false]);
      await db.hiddenNotice.updateMany({ data: { hiddenAt: ago(17 * HOUR) } });
      expect((await quietOf())!.isHidden).toBe(false);
      await outages.hideQuiet(owner, n.id, ago(HOUR)); // about something it never said
      expect(await db.hiddenNotice.count()).toBe(1);
    });
  });

  // ---------- the test message ----------

  describe('a test message', () => {
    const passed = (ms: number) =>
      db.$executeRaw`UPDATE "NumberTest" SET "sentAt" = "sentAt" - ${ms} * interval '1 millisecond', "answeredAt" = "answeredAt" - ${ms} * interval '1 millisecond'`;
    const testOf = async (viewer?: AuthenticatedUser) => (await listed(viewer)).test;
    /** Somebody sent one, waited, and saw two ticks. */
    const fail = async (id: string, viewer = owner) => {
      await tests.start(viewer, id);
      await passed(11 * MINUTE);
      const found = (await testOf(viewer))!;
      await tests.answer(viewer, id, found.id, 'TWO_TICKS');
      return found.id;
    };
    const quietNumber = () => add({ lastInboundAt: ago(2 * HOUR), quietSince: ago(2 * HOUR) });

    it('that arrives shows that it was just quiet', async () => {
      const n = await quietNumber();
      await tests.start(owner, n.id);
      await tests.start(owner, n.id);
      expect(await db.numberTest.count()).toBe(1);
      const waiting = (await testOf())!;
      expect(waiting).toMatchObject({ byId: owner.userId, answer: null, arrivedAt: null, hidden: [] });
      expect(waiting.waitUntil.getTime() - waiting.sentAt.getTime()).toBe(10 * MINUTE);
      await inbound(n.phoneNumberId, 'test');
      expect(await listed()).toMatchObject({ quiet: null, outage: null, gap: null, test: { arrivedAt: expect.any(Date), isAgain: false } });
      await outages.hideTest(owner, n.id, waiting.id, 'ARRIVED');
      expect((await testOf())!.hidden).toEqual(['ARRIVED']);
      expect(await db.numberOutage.count()).toBe(0);
    });

    it('that is here before they press the button counts too', async () => {
      const n = await add({ lastInboundAt: ago(2 * HOUR), quietSince: ago(2 * HOUR) });
      await inbound(n.phoneNumberId, 'test');
      await tests.start(owner, n.id);
      expect((await testOf())!.arrivedAt).not.toBeNull();
    });

    it('turns the number red only after two ticks, and not before ten minutes', async () => {
      const n = await quietNumber();
      await tests.start(owner, n.id);
      const { id } = (await testOf())!;
      await expect(tests.answer(owner, n.id, id, 'TWO_TICKS')).rejects.toThrow(/ten minutes/);
      await passed(11 * MINUTE);
      await tests.answer(owner, n.id, id, 'ONE_TICK');
      expect(await listed()).toMatchObject({ outage: null, test: { answer: 'ONE_TICK' } });
      await tests.answer(owner, n.id, id, 'TWO_TICKS');
      const { outage: found } = await listed();
      expect(found).toMatchObject({ cause: 'TEST', test: { byId: owner.userId, byName: 'Person OWNER' } });
      expect(await listed()).toMatchObject({ isConnected: true });
    });

    it('that failed keeps the number red until any message arrives, and then says what may be missing', async () => {
      const n = await quietNumber();
      const { lastInboundAt } = await row(n.id);
      await fail(n.id);
      await tests.start(owner, n.id); // testing again changes nothing by itself
      expect(await listed()).toMatchObject({ outage: { cause: 'TEST' }, test: { answer: null } });
      await inbound(n.phoneNumberId, 'at last');
      expect(await listed()).toMatchObject({
        outage: null,
        gap: { cause: 'TEST', result: 'NOTHING', from: lastInboundAt, checkerId: owner.userId },
        test: { answer: null, isAgain: true },
      });
      const { gap, test } = await listed();
      expect(gap!.to).toEqual(test!.arrivedAt); // so that one notice is enough for both
    });

    it('that failed is still open after connecting again, until a message arrives', async () => {
      const n = await quietNumber();
      await fail(n.id);
      expect(await phoneApp.reconnect(orgId, n.id)).toBe(true);
      expect(await listed()).toMatchObject({ outage: { cause: 'UNPROVEN', test: { byId: owner.userId } }, gap: { result: 'NOTHING' } });
      expect(await phoneApp.reconnect(orgId, n.id)).toBe(true); // once more
      expect((await outage())!.cause).toBe('UNPROVEN');
      await fail(n.id);
      expect((await outage())!.cause).toBe('TEST');
      // Repaired in another way, such as with a new QR code, while it still looked connected.
      await numbers.confirmLink(orgId, n.id);
      expect((await outage())!.cause).toBe('UNPROVEN');
      await expect(numbers.confirmLink(await organization(), n.id)).rejects.toThrow(/not found/);
      await passed(2 * DAY); // the test that failed is long ago, and still explains what the message means
      await tests.start(owner, n.id);
      await inbound(n.phoneNumberId, 'works');
      expect(await listed()).toMatchObject({ outage: null, test: { answer: null, isAgain: true } });
      expect((await listed()).gap).not.toBeNull();
    });

    it('that failed can be taken back for some seconds', async () => {
      const n = await quietNumber();
      const id = await fail(n.id);
      expect((await outage())!.cause).toBe('TEST');
      await tests.undo(owner, n.id, id);
      expect(await listed()).toMatchObject({ outage: null, gap: null, test: { id, answer: null } });
      await tests.answer(owner, n.id, id, 'TWO_TICKS');
      await passed(20_000);
      await expect(tests.undo(owner, n.id, id)).rejects.toThrow(/too late/);
      expect((await outage())!.cause).toBe('TEST');
      // Taking back the second one leaves what the first one showed.
      expect(await phoneApp.reconnect(orgId, n.id)).toBe(true);
      const second = await fail(n.id);
      await tests.undo(owner, n.id, second);
      expect((await outage())!.cause).toBe('UNPROVEN');
    });

    it('that is taken back after connecting again leaves nothing to prove', async () => {
      const n = await quietNumber();
      const id = await fail(n.id);
      await numbers.confirmLink(orgId, n.id);
      expect((await outage())!.cause).toBe('UNPROVEN');
      await tests.undo(owner, n.id, id);
      expect(await outage()).toBeNull();
    });

    it('that was read as failed too early is put right when it arrives late', async () => {
      const n = await quietNumber();
      await fail(n.id);
      await inbound(n.phoneNumberId, 'late test', ANN, ago(11 * MINUTE));
      expect(await listed()).toMatchObject({ outage: null, test: { arrivedAt: expect.any(Date) } });
      const { id } = (await testOf())!;
      await tests.answer(owner, n.id, id, 'TWO_TICKS'); // an old window
      expect(await outage()).toBeNull();
    });

    it('belongs to whoever sent it, and to nobody without access', async () => {
      const n = await quietNumber();
      const stranger = await person(await organization(), Role.OWNER);
      for (const who of [agent, stranger]) await expect(tests.start(who, n.id)).rejects.toThrow(/not found/);
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: n.id, userId: agent.userId } });
      await tests.start(agent, n.id);
      const { id } = (await testOf(agent))!;
      await passed(2 * HOUR);
      // Nobody answered: the owner can see whose it is.
      expect(await testOf()).toMatchObject({ id, byId: agent.userId, byName: 'Person AGENT', answer: null });
      await expect(tests.answer(owner, n.id, id, 'TWO_TICKS')).rejects.toThrow(/Test not found/);
      await expect(tests.undo(owner, n.id, id)).rejects.toThrow(/Test not found/);
      await expect(outages.hideTest(stranger, n.id, id, 'LATE')).rejects.toThrow(/not found/);
      await outages.hideTest(owner, n.id, id, 'LATE');
      expect([(await testOf())!.hidden, (await testOf(agent))!.hidden]).toEqual([['LATE'], []]);
      // The owner's own test does not take the question away from the agent.
      await tests.start(owner, n.id);
      expect([(await testOf())!.byId, (await testOf(agent))!.id]).toEqual([owner.userId, id]);
      await passed(DAY);
      expect([await testOf(), await testOf(agent)]).toEqual([null, null]);
    });

    it('makes no sense on a number that does not work anyway', async () => {
      const n = await add();
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      await expect(tests.start(owner, n.id)).rejects.toThrow(/nothing to test/);
    });

    it('that failed gives way to a real loss, and to a block, without forgetting what is missing', async () => {
      const n = await quietNumber();
      const { lastInboundAt } = await row(n.id);
      await fail(n.id);
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      expect((await outage())!.cause).toBe('PHONE_APP');
      await numbers.setLink(await row(n.id), true, new Date());
      expect(await listed()).toMatchObject({ outage: { cause: 'UNPROVEN' }, gap: { from: lastInboundAt } });

      await fail(n.id);
      await blocks.noteRefusal(await row(n.id), 368);
      expect((await outage())!.cause).toBe('BLOCKED');
      await blocks.handleAccountEvent(waba, unix(Date.now() + 2000), { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'REINSTATE' } });
      expect((await outage())!.cause).toBe('UNPROVEN');
    });

    it('is written so that the version before, which may have to come back, can still read it', async () => {
      const n = await quietNumber();
      await fail(n.id);
      const columns = () => db.numberOutage.findFirst({ where: { endedAt: null }, select: { cause: true, linkedCause: true } });
      expect(await columns()).toEqual({ cause: 'META', linkedCause: 'TEST' });
      await blocks.noteRefusal(await row(n.id), 368);
      expect(await columns()).toEqual({ cause: 'ACCESS', linkedCause: 'BLOCKED' });
      await blocks.handleAccountEvent(waba, unix(Date.now() + 2000), { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'REINSTATE' } });
      expect(await columns()).toEqual({ cause: 'ACCESS', linkedCause: 'UNPROVEN' });
      await numbers.setLink(await row(n.id), false, new Date(), 'PHONE_APP');
      expect(await columns()).toEqual({ cause: 'PHONE_APP', linkedCause: null });
      // A value more, and that version cannot list the numbers at all.
      const [{ values }] = await db.$queryRaw<{ values: string[] }[]>`SELECT enum_range(NULL::"OutageCause")::text[] AS "values"`;
      expect(values).toEqual([
        'PHONE_APP', 'PHONE_UNUSED', 'LINK_UNUSED', 'NUMBER_CHANGED', 'PERSONAL_APP', 'REREGISTERED', 'META', 'ACCESS', 'QR',
      ]);
    });

    it.each(['BLOCKED', 'TEST', 'UNPROVEN'] as const)('is over when the link ended while that version ran: %s', async (linkedCause) => {
      const n = await quietNumber();
      const lose = async () => {
        await db.numberOutage.create({
          data: { organizationId: orgId, whatsappNumberId: n.id, cause: 'ACCESS', linkedCause, startedAt: ago(HOUR) },
        });
        await db.whatsAppNumber.update({ where: { id: n.id }, data: { isConnected: false, unlinkReason: 'PHONE_APP' } });
      };
      await lose();
      expect(await listed()).toMatchObject({ isConnected: false, outage: null });
      await expect(outages.ask(owner, n.id)).rejects.toThrow(/works again/);
      await numbers.setLink(await row(n.id), true, new Date());
      expect(await listed()).toMatchObject({ isConnected: true, outage: null });
      expect(await db.numberOutage.count({ where: { endedAt: null } })).toBe(0);
    });

    it('does not stop messages when that version got a new access token', async () => {
      const n = await add({ onPhoneApp: false, metaLink: 'RECEIVING' });
      await inbound(n.phoneNumberId);
      await numbers.tokenRefused(await row(n.id));
      await expect(send()).rejects.toThrow(/not connected/);
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { isConnected: true, metaLink: 'RECEIVING' } });
      expect((await send()).status).toBe('SENT');
    });

    it('is not taken for a gap when that version ended it', async () => {
      const n = await quietNumber();
      await db.numberOutage.create({
        data: { organizationId: orgId, whatsappNumberId: n.id, cause: 'ACCESS', linkedCause: 'UNPROVEN', startedAt: ago(HOUR), endedAt: new Date() },
      });
      expect(await listed()).toMatchObject({ outage: null, gap: null });
    });

    it('leaves nothing open when a message arrives at the same moment as the answer', async () => {
      const n = await quietNumber();
      await tests.start(owner, n.id);
      const { id } = (await testOf())!;
      await passed(11 * MINUTE);
      await Promise.all([tests.answer(owner, n.id, id, 'TWO_TICKS'), inbound(n.phoneNumberId, 'just now')]);
      expect(await outage()).toBeNull();
    });
  });
});
