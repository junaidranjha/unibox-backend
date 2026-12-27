import { Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type ApprovedMessage } from '@prisma/client';
import { ApprovedMessagesController, ApprovedMessagesSwitch } from 'src/approved-messages/approved-messages.controller';
import type { ApprovedMessageDto } from 'src/approved-messages/approved-message.dto';
import { ApprovedMessagesService } from 'src/approved-messages/approved-messages.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { DailyLimitService } from 'src/approved-messages/daily-limit.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { ROLES_KEY } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { AccountProcessor } from 'src/webhooks/account.processor';
import { splitByKind } from 'src/webhooks/cloud-events';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { templateEvent, type FakeTemplate } from './fixtures/fake-templates';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STATUS = 'message_template_status_update';
const CATEGORY = 'template_category_update';

databaseSuite('approved messages', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up' };
  let db: PrismaClient;
  let sync: ApprovedSyncService;
  let messages: ApprovedMessagesService;
  let account: AccountProcessor;
  const realtime = {
    emitApprovedUpdated: jest.fn(),
    emitNumberUpdated: jest.fn(),
    numberViewers: jest.fn(),
  };

  let serial = Date.now();
  let owner: AuthenticatedUser;
  let agent: AuthenticatedUser;
  let waba: string;

  const person = async (organizationId: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `a${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `${role} ${serial}`, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async (): Promise<AuthenticatedUser> =>
    person((await db.organization.create({ data: { name: 'Example Shop', slug: `a${++serial}` } })).id, Role.OWNER);
  const number = async (organizationId: string, wabaId: string, more: object = {}) => {
    const token = `token-${++serial}`;
    meta.accounts.set(wabaId, meta.accounts.get(wabaId) ?? { phones: [], subscribed: true });
    meta.tokens.set(token, wabaId);
    return db.whatsAppNumber.create({
      data: { organizationId, wabaId, phoneNumberId: String(++serial), displayPhone: '+15550001000', displayName: 'Bookings', accessToken: token, metaLink: 'RECEIVING', ...more },
    });
  };
  const text = (more: object = {}) => ({
    name: 'Visit reminder', text: 'Hello [First name], your visit is on [Date]. See you then.', language: 'en',
    examples: { 'First name': 'Anna', Date: '3 May' }, ...more,
  });
  const create = (more: object = {}, user = owner) => messages.create(user, { ...text(more), wabaId: waba });
  const all = async (user = owner, wabaId = waba): Promise<ApprovedMessageDto[]> =>
    (await messages.list(user)).accounts.find((a) => a.wabaId === wabaId)?.messages ?? [];
  const seen = async (id: string, user = owner) => (await all(user)).find((m) => m.id === id);
  const row = (id: string): Promise<ApprovedMessage> => db.approvedMessage.findUniqueOrThrow({ where: { id } });
  const template = async (id: string): Promise<FakeTemplate> => {
    const { metaId } = await row(id);
    return meta.templates.of(waba).find((t) => t.id === metaId)!;
  };
  /** An event on its whole way: split, queued as an account event, handled. */
  const event = async (payload: object): Promise<void> => {
    const parts = splitByKind({ source: 'META', payload } as never);
    expect(parts.map((p) => p.kind)).toEqual(['ACCOUNT']);
    await account.process({ data: parts[0].data, attemptsMade: 0, opts: {} } as never);
  };
  const says = async (id: string, field: typeof STATUS | typeof CATEGORY, value: Record<string, unknown>, secondsAgo = 0): Promise<void> => {
    const known = await template(id);
    if (field === STATUS && !secondsAgo) known.status = String(value.event); // Meta's list says so too
    await event(templateEvent(waba, known, field, value, Math.floor(Date.now() / 1000) - secondsAgo));
  };
  /** The daily read, now. */
  const readNow = async (): Promise<void> => {
    await db.approvedAccount.updateMany({ data: { nextReadAt: new Date(0) } });
    await sync.sweep();
  };
  /** As if it had been sent long ago, so that Meta's list must have it. */
  const age = (id: string) => db.approvedMessage.update({ where: { id }, data: { sentAt: new Date(Date.now() - DAY) } });
  const news = () => realtime.emitApprovedUpdated.mock.calls.flatMap(([, users, n]) => (n ? [[users, n.state]] : []));

  beforeAll(async () => {
    env.META_GRAPH_API_URL = await meta.start();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    sync = new ApprovedSyncService(config, db as never, whatsapp, credentials, numbers, realtime as never);
    messages = new ApprovedMessagesService(db as never, whatsapp, sync, new DailyLimitService(db as never, sync));
    account = new AccountProcessor(db as never, { handleAccountEvent: jest.fn().mockResolvedValue(true) } as never, { handleAccountEvent: jest.fn() } as never, none, sync);
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await meta.stop();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    env.APPROVED_MESSAGES_ENABLED = true;
    Object.assign(meta.templates, { next: null, weak: null, silentAbout: null, category: null, pageSize: 100 });
    meta.broken = null;
    meta.onRequest = null;
    meta.calls = [];
    await db.organization.deleteMany();
    waba = String(++serial);
    owner = await workspace();
    agent = await person(owner.organizationId, Role.AGENT);
    const { id } = await number(owner.organizationId, waba);
    await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: id, userId: agent.userId } });
    realtime.numberViewers.mockResolvedValue([owner.userId, agent.userId]);
  });

  describe('for a new workspace', () => {
    it('prepares three messages once, and sends nothing', async () => {
      await Promise.all([all(), all(), all()]);
      expect((await all()).map((m) => [m.purpose, m.state, m.isAdvertising])).toEqual([
        ['ASK_NUMBER', 'draft', false], ['FIRST_MESSAGE', 'draft', true], ['ASKED_US', 'draft', false],
      ]);
      expect((await all()).find((m) => m.purpose === 'ASKED_US')!.text).toContain('from Example Shop.');
      for (const { id } of await all()) await messages.remove(owner, id);
      expect(await all()).toEqual([]);
      await readNow();
      expect(meta.calls).toEqual([]);
    });

    it('leaves numbers through 360dialog out', async () => {
      await number(owner.organizationId, 'other', { provider: 'THREESIXTYDIALOG' });
      expect((await messages.list(owner)).accounts.map((a) => a.wabaId)).toEqual([waba]);
      await expect(messages.create(owner, { ...text(), wabaId: 'other' })).rejects.toThrow(NotFoundException);
    });
  });

  describe('sending one to be approved', () => {
    it('gives Meta numbered blanks with examples', async () => {
      const { id, state } = await create();
      expect(state).toBe('waiting');
      expect(await template(id)).toMatchObject({
        language: 'en', category: 'UTILITY',
        components: [{ type: 'BODY', text: 'Hello {{1}}, your visit is on {{2}}. See you then.', example: { body_text: [['Anna', '3 May']] } }],
      });
    });

    it('sends the first message as advertising, only when the person was told', async () => {
      const { id, text: words, examples, name } = (await all()).find((m) => m.purpose === 'FIRST_MESSAGE')!;
      const dto = { name, text: words, examples, language: 'en' };
      await expect(messages.resend(owner, id, dto)).rejects.toThrow('has changed');
      await expect(create({ asAdvertising: true })).rejects.toThrow('has changed');
      const sent = await messages.resend(owner, id, { ...dto, asAdvertising: true });
      expect(sent).toMatchObject({ id, state: 'waiting', isAdvertising: true, allowed: { userId: owner.userId } });
      expect((await template(id)).category).toBe('MARKETING');
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      expect(await seen(id)).toMatchObject({ state: 'ready', newCheck: null });
    });

    it("adds WhatsApp's button to a copy of the one that asks for a number, also when that one was deleted", async () => {
      const ask = (await all()).find((m) => m.purpose === 'ASK_NUMBER')!;
      await messages.remove(owner, ask.id);
      const copy = await create({ text: 'Hello [First name], may we have your number? We would call you.', examples: { 'First name': 'A' }, purpose: ask.purpose });
      expect((await template(copy.id)).components[1]).toEqual({ type: 'BUTTONS', buttons: [{ type: 'REQUEST_CONTACT_INFO' }] });
      expect(copy.purpose).toBe('ASK_NUMBER');
    });

    it('sends a copy of the first message as advertising too, only when the person was told', async () => {
      await expect(create({ purpose: 'FIRST_MESSAGE' })).rejects.toThrow('has changed');
      for (const purpose of [null, 'ASKED_US', 'ASK_NUMBER']) {
        await expect(create({ purpose, asAdvertising: true })).rejects.toThrow('has changed');
      }
      expect(meta.templates.of(waba)).toEqual([]);
      const copy = await create({ purpose: 'FIRST_MESSAGE', asAdvertising: true });
      expect(copy).toMatchObject({ purpose: 'FIRST_MESSAGE', isAdvertising: true });
      expect((await template(copy.id)).category).toBe('MARKETING');
    });

    it('checks the text itself, whatever the browser says', async () => {
      await expect(create({ text: '[First name], hello there.' })).rejects.toThrow('starts with a blank');
      await expect(create({ examples: { 'First name': 'Anna' } })).rejects.toThrow('an example for every blank');
      await expect(create({ examples: { 'First name': 'Anna', Date: 5 } })).rejects.toThrow('an example for every blank');
      expect(meta.calls).toEqual([]);
    });

    it('takes the same text once, also from two people at the same moment', async () => {
      const results = await Promise.allSettled([create(), create({ name: 'Another' }), create({ name: 'Third' })]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(meta.templates.of(waba)).toHaveLength(1);
      await expect(create({ language: 'de' })).resolves.toMatchObject({ state: 'waiting' });
    });

    it('keeps nothing when Meta does not take it, and says why in our words', async () => {
      await all();
      meta.templates.next = { status: 400, code: 100, subcode: 2388293 };
      await expect(create()).rejects.toThrow('so few words');
      meta.templates.next = { status: 400, code: 80007 };
      await expect(create()).rejects.toThrow('Try again in an hour');
      meta.templates.next = { status: 403, code: 200 };
      await expect(create()).rejects.toThrow('whatsapp_business_management');
      expect(await all()).toHaveLength(3);
      // A prepared one is as it was.
      const { id, text: before } = (await all()).find((m) => m.purpose === 'ASKED_US')!;
      meta.templates.next = { status: 400, code: 100 };
      await expect(messages.resend(owner, id, text())).rejects.toThrow('did not take this message');
      expect(await seen(id)).toMatchObject({ state: 'draft', text: before, sentAt: null });
    });

    it('finds out later when an answer got lost', async () => {
      meta.templates.next = 'lost';
      const { id, state } = await create();
      expect(state).toBe('sending');
      await expect(messages.remove(owner, id)).rejects.toThrow('has not answered yet');
      await readNow();
      expect(await seen(id)).toMatchObject({ state: 'waiting' });
      expect((await row(id)).metaId).toBe(meta.templates.of(waba)[0].id);
    });

    it('can be sent again when nothing had arrived', async () => {
      meta.templates.next = 'never arrived';
      const { id } = await create();
      await readNow();
      expect((await seen(id))!.state).toBe('sending'); // the list can be a little behind
      await age(id);
      await readNow();
      expect((await seen(id))!.state).toBe('draft');
      await expect(messages.resend(owner, id, text())).resolves.toMatchObject({ id, state: 'waiting' });
    });

    it('believes an event that is faster than the answer', async () => {
      meta.onRequest = async (call) => {
        if (!call.startsWith('POST')) return;
        const [{ metaName }] = await db.approvedMessage.findMany({ where: { status: 'SENDING' } });
        await event(templateEvent(waba, { id: '123', name: metaName!, category: 'UTILITY' }, STATUS, { event: 'APPROVED' }));
      };
      const { id, state } = await create();
      expect(state).toBe('ready');
      expect((await row(id)).metaId).toBe(meta.templates.of(waba)[0].id);
    });

    it('believes an answer that says advertising, when the faster event did not say what it is', async () => {
      meta.templates.category = 'MARKETING';
      meta.onRequest = async (call) => {
        if (!call.startsWith('POST')) return;
        const [{ metaName }] = await db.approvedMessage.findMany({ where: { status: 'SENDING' } });
        await event(templateEvent(waba, { id: '123', name: metaName!, category: 'UTILITY' }, STATUS, { event: 'APPROVED' }));
      };
      const { id, state } = await create();
      expect(state).toBe('decide');
      expect(await all(agent)).toEqual([]);
      expect((await row(id)).metaId).toBe(meta.templates.of(waba)[0].id);
    });

    it('tries the next number when the access token of one lacks the right', async () => {
      const { accessToken: weak } = await number(owner.organizationId, waba); // the newest is asked first
      for (const [refusal, isListed] of [[{ status: 403, code: 200 }, true], [{ status: 400, code: 100, subcode: 33 }, false]] as const) {
        meta.templates.weak = { token: weak, ...refusal };
        await expect(create({ language: isListed ? 'en' : 'de' })).resolves.toMatchObject({ state: 'waiting' });
      }
      expect(await db.whatsAppNumber.count({ where: { wabaId: waba, metaLink: 'TOKEN_REFUSED' } })).toBe(0);
      await db.whatsAppNumber.deleteMany({ where: { accessToken: { not: weak } } }); // only the weak one is left
      await expect(create({ language: 'fr' })).rejects.toThrow('make a new token with this right');
    });

    it('needs a number whose access works, and marks one whose token Meta refuses', async () => {
      meta.tokens.clear();
      await expect(create()).rejects.toThrow('None of these numbers is connected');
      expect(await db.whatsAppNumber.findFirst({ where: { wabaId: waba } })).toMatchObject({ metaLink: 'TOKEN_REFUSED', isConnected: false });
      expect((await all()).every((m) => m.state === 'draft')).toBe(true);
      await number(owner.organizationId, waba); // another number of the account still works
      await expect(create()).resolves.toMatchObject({ state: 'waiting' });
    });
  });

  describe('what Meta decides', () => {
    it('becomes ready, and owners and admins hear which one', async () => {
      const { id } = await create();
      realtime.emitApprovedUpdated.mockClear();
      await says(id, STATUS, { event: 'APPROVED' });
      await says(id, STATUS, { event: 'APPROVED' }); // twice
      expect(await seen(id)).toMatchObject({ state: 'ready', isAdvertising: false });
      expect(news()).toEqual([[[owner.userId], 'ready']]);
      // The agent only hears that something changed.
      expect(realtime.emitApprovedUpdated).toHaveBeenCalledWith(owner.organizationId, [agent.userId]);
      expect((await all(agent)).map((m) => m.id)).toEqual([id]);
    });

    it('stays right when events come in the wrong order', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED' });
      await says(id, STATUS, { event: 'PENDING' }, 60);
      expect((await seen(id))!.state).toBe('ready');
    });

    it('can be used by nobody until somebody allows advertising, and can be stopped again', async () => {
      const { id } = await create();
      await expect(messages.allow(owner, id)).rejects.toThrow('has changed');
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      expect(await seen(id)).toMatchObject({ state: 'decide', newCheck: { until: expect.any(Date) } });
      expect(await all(agent)).toEqual([]);
      await expect(messages.allow(owner, id)).resolves.toMatchObject({ state: 'ready', allowed: { userId: owner.userId } });
      expect((await all(agent))[0]).toMatchObject({ id, isAdvertising: true, allowed: null, newCheck: null });
      await messages.stop(owner, id);
      expect(await all(agent)).toEqual([]);
    });

    it('says who opened the page to ask again, and forgets it when WhatsApp agrees', async () => {
      const { id } = await create();
      await expect(messages.opened(owner, id)).rejects.toThrow('has changed');
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      await messages.allow(owner, id);
      await expect(messages.opened(owner, id)).resolves.toMatchObject({ opened: { userId: owner.userId } });
      (await template(id)).category = 'UTILITY';
      await readNow(); // no event came
      expect(await seen(id)).toMatchObject({ state: 'ready', isAdvertising: false, allowed: null, opened: null });
    });

    it('is announced a day before, and turns by itself when no other event comes', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED' });
      const soon = Math.floor((Date.now() + DAY) / 1000);
      await says(id, CATEGORY, { correct_category: 'MARKETING', category_update_timestamp: soon });
      expect(await seen(id)).toMatchObject({ state: 'turns', changesAt: new Date(soon * 1000) });
      expect(await all(agent)).toHaveLength(1);
      await db.approvedMessage.update({ where: { id }, data: { comingAt: new Date(Date.now() - 1000) } });
      expect(await seen(id)).toMatchObject({ state: 'decide', isAdvertising: true });
      expect(await all(agent)).toEqual([]);
    });

    it('starts again after a pause that nobody told the end of', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED' });
      const known = await template(id);
      known.status = 'PAUSED';
      await says(id, STATUS, { event: 'PAUSED', other_info: { title: 'FIRST_PAUSE' } });
      const paused = await seen(id);
      expect(paused!.state).toBe('paused');
      expect(paused!.pausedUntil!.getTime()).toBeGreaterThan(Date.now() + 2.9 * HOUR);
      expect(await all(agent)).toEqual([]);
      await readNow();
      const { nextReadAt } = await db.approvedAccount.findFirstOrThrow({ where: { wabaId: waba } });
      expect(nextReadAt.getTime() - paused!.pausedUntil!.getTime()).toBe(MINUTE);
      known.status = 'APPROVED';
      await readNow();
      expect(await seen(id)).toMatchObject({ state: 'ready', pausedUntil: null });
    });

    it('is asked for every day, because events can get lost', async () => {
      const { id } = await create();
      Object.assign(await template(id), { status: 'REJECTED', rejected_reason: 'SCAM' });
      await readNow();
      expect(await seen(id)).toMatchObject({ state: 'refused', refusal: { reason: 'SCAM' } });
      expect((await db.approvedAccount.findFirstOrThrow({ where: { wabaId: waba } })).nextReadAt.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
      meta.calls = [];
      await sync.sweep(); // not due
      expect(meta.calls).toEqual([]);
    });

    it('is not taken from a list that somebody changed the message during', async () => {
      const { id } = await create();
      let isFirst = true;
      meta.onRequest = async (call) => {
        if (!call.startsWith('GET') || !isFirst) return;
        isFirst = false;
        await says(id, STATUS, { event: 'APPROVED' }); // the list below still says PENDING
      };
      await readNow();
      expect((await seen(id))!.state).toBe('ready');
    });

    it('notices that a message is gone, but only from a complete list', async () => {
      const { id } = await create();
      await age(id);
      await says(id, STATUS, { event: 'APPROVED' });
      const list = meta.templates.of(waba);
      const [own] = list.splice(0, 1);
      list.push(...[1, 2, 3].map((n) => ({ ...own, id: `other-${n}`, name: `made_elsewhere_${n}` })), own);
      meta.templates.pageSize = 2; // ours is on the second page
      await readNow();
      expect((await seen(id))!.state).toBe('ready');
      list.pop();
      meta.broken = { path: 'message_templates', status: 500 };
      await readNow();
      expect((await seen(id))!.state).toBe('ready');
      meta.broken = null;
      await readNow();
      expect((await seen(id))!.state).toBe('gone');
      expect(await all()).toHaveLength(4); // those made elsewhere are not shown
    });

    it('asks once a day while only a person can help, and at once when the page is opened after that', async () => {
      const { id } = await create();
      const next = async () => (await db.approvedAccount.findFirstOrThrow({ where: { wabaId: waba } })).nextReadAt.getTime() - Date.now();
      const { id: numberId, accessToken } = await db.whatsAppNumber.findFirstOrThrow({ where: { wabaId: waba } });
      meta.templates.weak = { token: accessToken, status: 403, code: 200 };
      await readNow();
      expect(await next()).toBeGreaterThan(23 * HOUR);
      meta.templates.weak = null;
      await db.whatsAppNumber.update({ where: { id: numberId }, data: { isConnected: false, onPhoneApp: true } });
      await readNow();
      expect(await next()).toBeGreaterThan(23 * HOUR);
      await db.approvedAccount.updateMany({ data: { lastReadAt: new Date(Date.now() - 2 * DAY), nextReadAt: new Date(Date.now() + 23.5 * HOUR) } });
      await all();
      expect(await next()).toBeGreaterThan(23 * HOUR); // still no number to ask with
      await db.whatsAppNumber.update({ where: { id: numberId }, data: { isConnected: true } });
      await all(agent);
      expect(await next()).toBeGreaterThan(23 * HOUR);
      await all();
      expect(await next()).toBeLessThanOrEqual(0);
      (await template(id)).status = 'APPROVED';
      await sync.sweep();
      expect((await seen(id))!.state).toBe('ready');
    });

    it('waits after a failed read, however often the page is opened', async () => {
      await create();
      const { accessToken } = await db.whatsAppNumber.findFirstOrThrow({ where: { wabaId: waba } });
      const wanted: Array<[object, number]> = [
        [{ status: 400, code: 80007 }, HOUR], // Meta wants fewer requests
        [{ status: 403, code: 200 }, DAY],
      ];
      for (const [refusal, wait] of wanted) {
        meta.templates.weak = { token: accessToken, ...refusal } as never;
        await db.approvedAccount.updateMany({ data: { lastReadAt: new Date(Date.now() - 2 * DAY) } });
        await readNow();
        meta.calls = [];
        for (let i = 0; i < 5; i++) {
          await all();
          await sync.sweep();
        }
        expect(meta.calls).toEqual([]);
        const { nextReadAt } = await db.approvedAccount.findFirstOrThrow({ where: { wabaId: waba } });
        expect(Math.round((nextReadAt.getTime() - Date.now()) / MINUTE)).toBe(wait / MINUTE);
      }
    });

    it('says since when nothing is known', async () => {
      const { id } = await create();
      const longAgo = new Date(Date.now() - 3 * DAY);
      await db.approvedMessage.update({ where: { id }, data: { sentAt: longAgo } });
      await db.approvedAccount.updateMany({ data: { lastReadAt: longAgo } });
      expect((await messages.list(owner)).accounts[0].unknownSince).toEqual(longAgo);
      await readNow();
      expect((await messages.list(owner)).accounts[0].unknownSince).toBeNull();
    });
  });

  describe("events that are older than Meta's list", () => {
    it('do not undo it, so nobody uses advertising without a yes', async () => {
      const { id } = await create();
      const known = await template(id);
      Object.assign(known, { status: 'APPROVED', category: 'MARKETING' });
      await readNow();
      await messages.allow(owner, id);
      await event(templateEvent(waba, known, STATUS, { event: 'APPROVED', message_template_category: 'UTILITY' }, Math.floor(Date.now() / 1000) - 7200));
      expect(await seen(id)).toMatchObject({ state: 'ready', isAdvertising: true, allowed: { userId: owner.userId } });
      await messages.stop(owner, id);
      expect(await all(agent)).toEqual([]);
    });

    it('reading a list that says nothing new disturbs nobody', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED' });
      realtime.emitApprovedUpdated.mockClear();
      await readNow();
      await db.approvedMessage.update({ where: { id }, data: { statusAt: new Date(Date.now() - DAY) } });
      await readNow();
      expect((await row(id)).statusAt!.getTime()).toBeGreaterThan(Date.now() - 1.1 * HOUR);
      expect(realtime.emitApprovedUpdated).not.toHaveBeenCalled();
    });
  });

  describe('a new text', () => {
    it('takes the place of a refused one, which is deleted at Meta', async () => {
      const { id } = await create();
      const old = await template(id);
      old.status = 'REJECTED';
      await says(id, STATUS, { event: 'REJECTED', reason: 'SCAM' });
      await expect(messages.resend(owner, id, text())).rejects.toThrow('already answered');
      const sent = await messages.resend(owner, id, text({ text: 'Hello [First name], see you on [Date] at our house.' }));
      expect(sent).toMatchObject({ id, state: 'waiting', refusal: null });
      expect(meta.templates.of(waba).map((t) => t.id)).toEqual([(await row(id)).metaId]);
      // A late event about the old one changes nothing.
      await event(templateEvent(waba, old, STATUS, { event: 'APPROVED' }));
      expect((await seen(id))!.state).toBe('waiting');
    });

    it('leaves the old one alone when Meta does not take the new one', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      const before = await row(id);
      meta.templates.next = { status: 400, code: 100 };
      await expect(messages.resend(owner, id, text({ text: 'Hello [First name], this is about [Date] again.' }))).rejects.toThrow('did not take');
      expect(await row(id)).toEqual({ ...before, updatedAt: expect.any(Date) });
      expect(await template(id)).toBeDefined();
    });

    it('is not taken for a message that is in use', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED' });
      await expect(messages.resend(owner, id, text({ text: 'Something else for [First name] entirely.' }))).rejects.toThrow('has changed');
    });

    it('deletes the old one later when Meta did not answer', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'REJECTED' });
      meta.onRequest = (call) => {
        if (call.startsWith('DELETE')) meta.templates.next = 'never arrived';
      };
      await messages.resend(owner, id, text({ text: 'Hello [First name], see you on [Date] at our house.' }));
      expect(meta.templates.of(waba)).toHaveLength(2);
      meta.onRequest = null;
      await readNow();
      expect(meta.templates.of(waba)).toHaveLength(1);
      expect((await row(id)).oldMetaId).toBeNull();
    });
  });

  describe('no template stays at Meta that nobody here knows', () => {
    const NEW = 'Hello [First name], see you on [Date] at our house.';
    const refused = async (): Promise<string> => {
      const { id } = await create();
      await says(id, STATUS, { event: 'REJECTED' });
      return id;
    };
    const ids = () => meta.templates.of(waba).map((t) => t.id);

    it('when somebody deletes a message while a colleague sends a new text for it', async () => {
      const id = await refused();
      let isFirst = true;
      meta.onRequest = async (call) => {
        if (!call.startsWith('DELETE') || !isFirst) return;
        isFirst = false;
        await messages.resend(owner, id, text({ text: NEW }));
      };
      await expect(messages.remove(owner, id)).rejects.toThrow('has changed');
      expect(await seen(id)).toMatchObject({ state: 'waiting', text: NEW });
      expect(ids()).toEqual([(await row(id)).metaId]);
    });

    it('when Meta does not answer about the old one while the message is deleted', async () => {
      const id = await refused();
      meta.templates.silentAbout = (await row(id)).metaId;
      await messages.resend(owner, id, text({ text: NEW }));
      await expect(messages.remove(owner, id)).rejects.toThrow('did not answer');
      expect(await seen(id)).toMatchObject({ state: 'waiting' });
      expect(ids()).toHaveLength(2); // nothing happened, also not to the new one
      meta.templates.silentAbout = null;
      await messages.remove(owner, id);
      expect([ids(), await seen(id)]).toEqual([[], undefined]);
    });

    it('when a third text follows before the first is deleted', async () => {
      const id = await refused();
      meta.templates.silentAbout = (await row(id)).metaId;
      await messages.resend(owner, id, text({ text: NEW }));
      await says(id, STATUS, { event: 'REJECTED' });
      const third = text({ text: 'Hello [First name], we expect you on [Date], as agreed.' });
      await expect(messages.resend(owner, id, third)).rejects.toThrow('has not deleted the text before this one yet');
      meta.templates.silentAbout = null;
      await messages.resend(owner, id, third);
      expect(ids()).toEqual([(await row(id)).metaId]);
    });

    it('when the access token may not delete the old one: tried again later', async () => {
      const id = await refused();
      meta.onRequest = (call) => {
        if (call.startsWith('DELETE')) meta.templates.next = { status: 403, code: 200 };
      };
      await messages.resend(owner, id, text({ text: NEW }));
      expect((await row(id)).oldMetaId).not.toBeNull();
      meta.onRequest = null;
      await readNow();
      expect(ids()).toEqual([(await row(id)).metaId]);
    });

    it('but one that Meta switched off, and never deletes, does not hold up the rest', async () => {
      const id = await refused();
      meta.templates.silentAbout = (await row(id)).metaId;
      await messages.resend(owner, id, text({ text: NEW }));
      meta.templates.silentAbout = null;
      meta.templates.of(waba)[0].status = 'DISABLED';
      await messages.remove(owner, id);
      expect(await seen(id)).toBeUndefined();
    });
  });

  describe('deleting', () => {
    it('says what is missing when the access token may not delete', async () => {
      const { id } = await create();
      const { accessToken } = await db.whatsAppNumber.findFirstOrThrow({ where: { wabaId: waba } });
      meta.templates.weak = { token: accessToken, status: 403, code: 200 };
      await expect(messages.remove(owner, id)).rejects.toThrow('make a new token with this right');
      expect(await seen(id)).toBeDefined();
    });

    it('keeps it when Meta refuses to delete it, and then also refuses its list', async () => {
      const { id } = await create();
      meta.templates.next = { status: 400, code: 100 };
      meta.onRequest = (call) => {
        if (call.startsWith('GET')) meta.broken = { path: 'message_templates', status: 400 };
      };
      await expect(messages.remove(owner, id)).rejects.toThrow('did not delete');
      expect(await seen(id)).toBeDefined();
    });

    it('deletes it at Meta too', async () => {
      const { id } = await create();
      await messages.remove(owner, id);
      expect([meta.templates.of(waba), await seen(id)]).toEqual([[], undefined]);
    });

    it('is honest when Meta gave no answer, and works when it was gone already', async () => {
      const { id } = await create();
      meta.templates.next = 'lost';
      await expect(messages.remove(owner, id)).rejects.toThrow('may be deleted already');
      expect(await seen(id)).toBeDefined();
      await messages.remove(owner, id);
      expect(await seen(id)).toBeUndefined();
    });

    it('keeps it when Meta refuses', async () => {
      const { id } = await create();
      meta.templates.next = { status: 400, code: 100 };
      await expect(messages.remove(owner, id)).rejects.toThrow('did not delete');
      expect(await seen(id)).toBeDefined();
    });

    it('does not ask Meta to delete what it switched off', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'DISABLED', other_info: { title: 'DISABLED' } });
      meta.calls = [];
      await messages.remove(owner, id);
      expect(meta.calls).toEqual([]);
    });
  });

  describe('who may', () => {
    it('only the workspace a message belongs to', async () => {
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      const stranger = await workspace();
      for (const act of [
        () => messages.allow(stranger, id), () => messages.stop(stranger, id), () => messages.opened(stranger, id),
        () => messages.remove(stranger, id), () => messages.resend(stranger, id, text()),
        () => messages.create(stranger, { ...text(), wabaId: waba }),
      ]) await expect(act()).rejects.toThrow(NotFoundException);
      expect((await messages.list(stranger)).accounts).toEqual([]);
      expect(await seen(id)).toMatchObject({ state: 'decide', allowed: null });
    });

    it('two workspaces with the same Meta account follow it both, each for its own messages', async () => {
      const other = await workspace();
      await number(other.organizationId, waba);
      const mine = await create();
      const theirs = await messages.create(other, { ...text({ text: 'Hello [First name], theirs is on [Date], not ours.' }), wabaId: waba });
      expect((await all(other)).map((m) => m.id)).not.toContain(mine.id);
      expect((await all()).map((m) => m.id)).not.toContain(theirs.id);
      realtime.emitApprovedUpdated.mockClear();
      await says(theirs.id, STATUS, { event: 'APPROVED' });
      expect((await row(mine.id)).status).toBe('WAITING');
      expect(realtime.emitApprovedUpdated.mock.calls.every(([org]) => org === other.organizationId)).toBe(true);
      // One workspace losing its access does not stop the other.
      for (const t of meta.templates.of(waba)) t.status = 'APPROVED';
      const { accessToken } = await db.whatsAppNumber.findFirstOrThrow({ where: { organizationId: other.organizationId } });
      meta.tokens.delete(accessToken);
      await readNow();
      expect((await row(mine.id)).status).toBe('APPROVED');
      expect(await db.approvedMessage.count({ where: { organizationId: owner.organizationId } })).toBe(4);
    });

    it('an agent sees only what they may use, on a number they see', async () => {
      const { id } = await create();
      expect(await all(agent)).toEqual([]);
      await says(id, STATUS, { event: 'APPROVED' });
      expect((await messages.list(agent)).managers).toEqual([expect.stringMatching(/^OWNER/)]);
      expect((await all(agent))[0]).toMatchObject({ id, sentAt: null, refusal: null });
      await db.numberAssignment.deleteMany();
      expect((await messages.list(agent)).accounts).toEqual([]);
    });

    it('nobody but owners and admins changes anything', () => {
      const { list, seen, ...changing } = Object.getOwnPropertyDescriptors(ApprovedMessagesController.prototype);
      for (const { value } of [list, seen]) expect(Reflect.getMetadata(ROLES_KEY, value as object)).toBeUndefined();
      for (const [name, { value }] of Object.entries(changing)) {
        if (name !== 'constructor') expect([name, Reflect.getMetadata(ROLES_KEY, value as object)]).toEqual([name, [Role.OWNER, Role.ADMIN]]);
      }
    });

    it('nothing exists while it is switched off', async () => {
      const { id } = await create();
      const payload = templateEvent(waba, await template(id), STATUS, { event: 'APPROVED' });
      env.APPROVED_MESSAGES_ENABLED = false;
      expect(() => new ApprovedMessagesSwitch(sync).canActivate()).toThrow(NotFoundException);
      meta.calls = [];
      await event(payload);
      await readNow();
      expect([(await row(id)).status, meta.calls]).toEqual(['WAITING', []]);
    });

    it('a deleted person leaves their permission behind without a name', async () => {
      const admin = await person(owner.organizationId, Role.ADMIN);
      const { id } = await create();
      await says(id, STATUS, { event: 'APPROVED', message_template_category: 'MARKETING' });
      await messages.allow(admin, id);
      await db.user.delete({ where: { id: admin.userId } });
      expect(await seen(id)).toMatchObject({ state: 'ready', allowed: { userId: null, name: null } });
    });
  });
});
