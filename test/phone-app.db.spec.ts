import { Logger, NotFoundException } from '@nestjs/common';
import { ImportState, MessageDirection, PrismaClient, Role, UnlinkReason } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { setTimeout as sleep } from 'node:timers/promises';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { ImportedChatsService } from 'src/conversations/imported-chats.service';
import type { ListConversationsQueryDto } from 'src/conversations/dto/conversation.dto';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MessagesService } from 'src/messages/messages.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import type { WebhookEventData, WebhookJobData, WebhookSource } from 'src/queues/queue.constants';
import { AccountProcessor } from 'src/webhooks/account.processor';
import { splitByKind } from 'src/webhooks/cloud-events';
import { HistoryProcessor } from 'src/webhooks/history.processor';
import { WebhookInboxService } from 'src/webhooks/webhook-inbox.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { EmbeddedSignupService } from 'src/whatsapp-numbers/embedded-signup.service';
import { MetaLinkCheckService } from 'src/whatsapp-numbers/meta-link-check.service';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { NumberOutagesService } from 'src/whatsapp-numbers/number-outages.service';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { PhoneImportService } from 'src/whatsapp-numbers/phone-import.service';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import { WhatsAppNumbersController } from 'src/whatsapp-numbers/whatsapp-numbers.controller';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SHOP = '15550001000';
const seconds = (ago = 0): string => String(Math.floor((Date.now() - ago) / 1000));

databaseSuite('a number used next to the WhatsApp Business app', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up' };
  let db: PrismaClient;
  let chats: ConversationsService;
  let numbers: WhatsAppNumbersService;
  let imports: PhoneImportService;
  let phoneApp: PhoneAppService;
  let live: WebhookProcessor;
  let liveWith: (inbox: WebhookInboxService) => WebhookProcessor;
  let embeddedSignup: EmbeddedSignupService;
  let outages: NumberOutagesService;
  let blocks: NumberBlocksService;
  const files = { markChats: jest.fn(), start: jest.fn() };
  let history: HistoryProcessor;
  let account: AccountProcessor;
  let orgs: OrganizationsService;
  let messages: MessagesService;
  const realtime = {
    emitConversationUpdated: jest.fn(),
    emitConversationCreated: jest.fn(),
    emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(),
    emitNumberUpdated: jest.fn(),
    emitNumberAsked: jest.fn(),
    numberViewers: jest.fn().mockResolvedValue([]),
  };
  const mediaQueue = { add: jest.fn() };
  const storage = { save: jest.fn(), remove: jest.fn() };

  let orgId: string;
  let owner: AuthenticatedUser;
  let agent: AuthenticatedUser;
  let serial = Date.now();
  /** Meta's ids for one customer. New ones per test, because phone number ids are unique in the database. */
  let waba: string;
  let phoneId: string;

  const person = async (organizationId: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `p${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `Person ${role}`, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const organization = async () => (await db.organization.create({ data: { name: 'O', slug: `o${++serial}` } })).id;

  const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
  beforeAll(async () => {
    env.META_GRAPH_API_URL = await meta.start();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    const urls = { toClientUrl: (_id: string, url: string | null) => url };
    chats = new ConversationsService(db as never, urls as never, realtime as never);
    const assignments = new AssignmentsService(db as never, chats, realtime as never);
    numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, files as never, whatsapp);
    imports = new PhoneImportService(db as never, chats, realtime as never, credentials, whatsapp);
    blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    phoneApp = new PhoneAppService(config, db as never, numbers, imports, whatsapp, credentials);
    liveWith = (inbox) => new WebhookProcessor(
      db as never, chats, assignments, realtime as never, config, none, storage as never, credentials,
      mediaQueue as never, phoneApp, numbers, blocks,
      { customerWrote: jest.fn() } as never, { customerWrote: jest.fn() } as never,
      { noteStatus: () => Promise.resolve() } as never, none, inbox,
    );
    live = liveWith(none);
    embeddedSignup = new EmbeddedSignupService(config, numbers, whatsapp, phoneApp);
    outages = new NumberOutagesService(db as never, realtime as never, { about: async () => new Map() } as never);
    account = new AccountProcessor(db as never, phoneApp, blocks, none, { handleEvent: jest.fn() } as never);
    history = new HistoryProcessor(db as never, chats, new ImportedChatsService(db as never, chats), realtime as never, imports, phoneApp, mediaQueue as never, none, config);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, storage as never, credentials, numbers, blocks, none, none);
    orgs = new OrganizationsService(
      db as never, { confirmPassword: jest.fn() } as never, { logoutBeforeDelete: jest.fn() } as never, files as never,
      { revoke: jest.fn() } as never, phoneApp,
    );
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await meta.stop();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    env.COEXISTENCE_ENABLED = true;
    meta.calls = [];
    meta.syncs = [];
    meta.broken = null;
    meta.cutOff = null;
    meta.onRequest = null;
    meta.appId = '1';
    env.META_APP_ID = '1';
    await db.organization.deleteMany();
    orgId = await organization();
    owner = await person(orgId, Role.OWNER);
    agent = await person(orgId, Role.AGENT);
    waba = `7${++serial}`;
    phoneId = `9${++serial}`;
  });

  // ---------- helpers ----------

  const onboard = (phone: Parameters<FakeMeta['onboard']>[1] = { id: phoneId, display_phone_number: '+1 555-000-1000' }) =>
    meta.onboard(waba, phone);
  const connectPhone = (params: Omit<Parameters<PhoneAppService['connect']>[0], 'userId'>) =>
    phoneApp.connect({ userId: owner.userId, ...params });
  /** Connect the usual number, and wait until names and chats have been asked for. */
  const connect = async (organizationId = orgId, phoneNumberId: string | undefined = phoneId) => {
    const asked = jest.spyOn(imports, 'ask');
    const dto = await connectPhone({ organizationId, code: onboard(), wabaId: waba, phoneNumberId });
    await asked.mock.results[0].value;
    asked.mockRestore();
    return dto;
  };
  const row = (id: string) => db.whatsAppNumber.findUniqueOrThrow({ where: { id }, include: { phoneImport: true } });

  const deliver = async (payload: unknown, source: WebhookSource = 'META') => {
    const event = { kind: 'meta', source, payload, receivedAt: '' } as WebhookEventData;
    for (const { kind, data } of splitByKind(event)) {
      const worker = !kind ? live : kind === 'ACCOUNT' ? account : history;
      await worker.process({ data, attemptsMade: 0, opts: {} } as never);
    }
  };
  const liveParts = (payload: unknown) =>
    splitByKind({ kind: 'meta', source: 'META', payload, receivedAt: '' }).filter((p) => !p.kind).map((p) => p.data);
  const metadata = () => ({ display_phone_number: SHOP, phone_number_id: phoneId });
  const event = (field: string, value: object, entry: object = {}) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: waba, time: Number(seconds()), changes: [{ field, value }], ...entry }],
  });
  const on = (field: string, value: object) =>
    deliver(event(field, { messaging_product: 'whatsapp', metadata: metadata(), ...value }));
  const text = (id: string, from: string, body: string, ago = 0, more = {}) => ({
    from, id, timestamp: seconds(ago), type: 'text', text: { body }, ...more,
  });
  /** An answer that comes much sooner counts as sent by the phone itself. */
  const TYPING = 10_000;
  const inbound = (id: string, from: string, body: string, ago = 0) =>
    on('messages', { contacts: [{ wa_id: from, profile: { name: 'Their own name' } }], messages: [text(id, from, body, ago)] });
  const echo = (id: string, to: string, body: string, ago = 0) =>
    on('smb_message_echoes', { message_echoes: [text(id, SHOP, body, ago, { to })] });
  const chunk = (progress: number, threads: object[], order = 1) =>
    on('history', { history: [{ metadata: { phase: 0, chunk_order: order, progress }, threads }] });
  const thread = (id: string, ...messages: object[]) => ({ id, context: { wa_id: id }, messages });
  const name = (phone: string, full_name: string | null, ago = 0) => ({
    type: 'contact',
    action: full_name === null ? 'remove' : 'add',
    contact: { phone_number: phone, ...(full_name === null ? {} : { full_name }) },
    metadata: { timestamp: seconds(ago) },
  });
  const chat = (waId: string, whatsappNumberId?: string) =>
    db.conversation.findFirstOrThrow({
      where: { contact: { waId }, whatsappNumberId },
      include: { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }, assignment: true, contact: true },
    });
  const controller = () => {
    const none = {} as never;
    const unofficial = { logoutBeforeDelete: jest.fn() } as never;
    const settings = { get: () => true } as never;
    return new WhatsAppNumbersController(numbers, embeddedSignup, none, unofficial, none, phoneApp, settings, outages, none, blocks);
  };
  const deleteNumber = (id: string, by = owner) => controller().remove(by, id);
  /** Do something once, while Meta is being asked this. */
  const during = (call: string, act: () => Promise<unknown>) => {
    meta.onRequest = (asked) => {
      if (asked !== call) return;
      meta.onRequest = null;
      return act();
    };
  };
  const texts = async (waId: string) => (await chat(waId)).messages.map((m) => m.text);

  // ---------- connecting ----------

  describe('connecting', () => {
    it('proves the number with Meta before subscribing, and never registers it', async () => {
      const dto = await connect();
      expect(meta.calls).toEqual([
        'GET /oauth/access_token',
        `GET /${waba}/phone_numbers`,
        `GET /${phoneId}`,
        `POST /${waba}/subscribed_apps`,
        `POST /${phoneId}/smb_app_data`,
        `POST /${phoneId}/smb_app_data`,
      ]);
      expect(meta.syncs).toEqual([`${phoneId} smb_app_state_sync`, `${phoneId} history`]);
      expect(dto).toMatchObject({ displayName: 'Example Shop', isConnected: true, phoneApp: { unlinkReason: null } });
      const saved = await row(dto.id);
      expect(saved).toMatchObject({ onPhoneApp: true, phoneNumberId: phoneId, wabaId: waba });
      expect(saved.phoneImport).toMatchObject({ contactsState: 'REQUESTED', historyState: 'REQUESTED', nextTryAt: null });
      expect(saved.phoneImport!.historyRequestId).toMatch(/^request-/);
      // Asked once only, whatever the timer does.
      await imports.sweep();
      expect(meta.syncs).toHaveLength(2);
    });

    it('finds the number itself when the browser only knows the account', async () => {
      onboard({ id: '1', display_phone_number: '+1 555 1', last_onboarded_time: '2025-01-01T00:00:00+0000' });
      onboard({ id: '2', display_phone_number: '+1 555 2', is_on_biz_app: false });
      const code = onboard();
      const dto = await connectPhone({ organizationId: orgId, code, wabaId: waba });
      expect(dto.phoneNumberId).toBe(phoneId);
    });

    it('does not guess between two numbers', async () => {
      const last_onboarded_time = '2026-12-01T00:00:00+0000';
      onboard({ id: '1', display_phone_number: '+1 555 1', last_onboarded_time });
      const code = onboard({ id: '2', display_phone_number: '+1 555 2', last_onboarded_time });
      await expect(connectPhone({ organizationId: orgId, code, wabaId: waba })).rejects.toThrow(/more than one number/);
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
    });

    it("refuses ids that the customer's own access does not confirm", async () => {
      const code = onboard();
      meta.onboard('666', { id: '667', display_phone_number: '+1 555 6' });
      await expect(
        connectPhone({ organizationId: orgId, code, wabaId: '666', phoneNumberId: '667' }),
      ).rejects.toThrow(/did not confirm/);
      await expect(
        connectPhone({ organizationId: orgId, code: onboard(), wabaId: waba, phoneNumberId: '667' }),
      ).rejects.toThrow(/Nothing was connected/);
      expect(meta.calls.filter((c) => c.includes('subscribed_apps'))).toEqual([]);
      expect(await db.whatsAppNumber.count()).toBe(0);
    });

    it('refuses a number that is not in the phone app', async () => {
      const code = onboard({ id: phoneId, display_phone_number: '+1 555', is_on_biz_app: false });
      await expect(
        connectPhone({ organizationId: orgId, code, wabaId: waba, phoneNumberId: phoneId }),
      ).rejects.toThrow(/not in the WhatsApp Business app/);
    });

    it('says so when the code was used or ran out of time', async () => {
      await expect(connectPhone({ organizationId: orgId, code: 'old', wabaId: waba })).rejects.toThrow(/ran out of time/);
    });

    it('never lets two workspaces have the same number, not even while it is disconnected', async () => {
      const { id } = await connect();
      const other = await organization();
      const subscribed = () => meta.calls.filter((c) => c.includes('subscribed_apps')).length;
      const before = subscribed();
      await expect(connect(other)).rejects.toThrow(/another ingeniousTrio workspace/);
      await db.whatsAppNumber.update({ where: { id }, data: { isConnected: false } });
      await expect(connect(other)).rejects.toThrow(/another ingeniousTrio workspace/);
      // Also when Meta gave the same phone new ids.
      phoneId = `9${++serial}`;
      await expect(connect(other)).rejects.toThrow(/another ingeniousTrio workspace/);
      expect(subscribed()).toBe(before);
      expect(await db.whatsAppNumber.count({ where: { organizationId: other } })).toBe(0);
    });

    it('lets only one of two workspaces win when both connect at the same moment', async () => {
      const other = await organization();
      const [a, b] = [onboard(), onboard()];
      const tries = await Promise.allSettled(
        [[orgId, a], [other, b]].map(([organizationId, code]) =>
          connectPhone({ organizationId, code, wabaId: waba, phoneNumberId: phoneId }),
        ),
      );
      expect(tries.map((t) => t.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await db.whatsAppNumber.count({ where: { phoneNumberId: phoneId } })).toBe(1);
    });

    it('is not held up by a phone that another workspace only typed in', async () => {
      const typed = { displayName: 'QR', displayPhone: `+${SHOP}`, accessToken: 't', provider: 'UNOFFICIAL' as const };
      await numbers.create(await organization(), { ...typed, phoneNumberId: 'session-1' });
      await connect();
      const own = await organization();
      await db.whatsAppNumber.deleteMany({ where: { organizationId: orgId } });
      await numbers.create(own, { ...typed, phoneNumberId: 'session-2' });
      await expect(connect(own)).rejects.toThrow(/connected in another way/);
    });

    it('does nothing at all while the setting is off', async () => {
      const { id } = await connect();
      await phoneApp.disconnect(orgId, id);
      env.COEXISTENCE_ENABLED = false;
      meta.calls = [];
      await expect(connect()).rejects.toThrow(/not available yet/);
      await expect(phoneApp.reconnect(orgId, id)).rejects.toThrow(/not available yet/);
      expect(meta.calls).toEqual([]);
    });

    it('keeps receiving for connected numbers when the setting is switched off later', async () => {
      await connect();
      env.COEXISTENCE_ENABLED = false;
      await inbound('w1', '15550002001', 'still there?');
      expect(await texts('15550002001')).toEqual(['still there?']);
    });
  });

  describe('asking for names and older chats', () => {
    const due = (id: string) =>
      db.phoneImport.update({ where: { whatsappNumberId: id }, data: { nextTryAt: new Date(0) } });

    it('tries again when Meta does not answer, names first', async () => {
      meta.broken = { path: 'smb_app_data', status: 503 };
      const { id } = await connect();
      expect((await row(id)).phoneImport).toMatchObject({ contactsState: 'WAITING', historyState: 'WAITING', attempts: 1 });
      expect(meta.calls.filter((c) => c.includes('smb_app_data'))).toHaveLength(1);
      meta.broken = null;
      await imports.sweep(); // not due yet
      expect(meta.syncs).toEqual([]);
      await due(id);
      await imports.sweep();
      expect(meta.syncs).toEqual([`${phoneId} smb_app_state_sync`, `${phoneId} history`]);
    });

    it('gives up after many refusals, or after 24 hours', async () => {
      meta.broken = { path: 'smb_app_data', status: 400 };
      const { id } = await connect();
      for (let i = 0; i < 9; i++) {
        await due(id);
        await imports.sweep();
      }
      expect((await row(id)).phoneImport).toMatchObject({ contactsState: 'FAILED', historyState: 'FAILED', nextTryAt: null });

      await db.phoneImport.update({
        where: { whatsappNumberId: id },
        data: { startedAt: new Date(Date.now() - DAY - HOUR), historyState: 'WAITING', nextTryAt: new Date(0) },
      });
      meta.broken = null;
      await imports.sweep();
      expect(meta.syncs).toEqual([]);
      expect((await row(id)).phoneImport!.historyState).toBe(ImportState.FAILED);
    });

    it('notices when Meta stops before the end, and carries on if more comes', async () => {
      const { id } = await connect();
      await chunk(40, [thread('15550002001', text('h1', '15550002001', 'a', DAY))]);
      await db.phoneImport.update({
        where: { whatsappNumberId: id },
        data: { startedAt: new Date(Date.now() - 3 * DAY), lastEventAt: new Date(Date.now() - 2 * DAY) },
      });
      await imports.sweep();
      expect((await row(id)).phoneImport).toMatchObject({ historyState: 'STALLED', progress: 40 });
      await chunk(100, [thread('15550002001', text('h2', '15550002001', 'b', HOUR))]);
      expect((await row(id)).phoneImport).toMatchObject({ historyState: 'DONE', progress: 100, messages: 2 });
    });
  });

  // ---------- older chats ----------

  describe('older chats', () => {
    const customer = '15550002001';
    const old = [
      text('h1', customer, 'Do you open on Sunday?', 9 * DAY),
      text('h2', SHOP, 'Yes, from ten', 9 * DAY - HOUR, { history_context: { status: 'READ' } }),
      text('h3', customer, 'And today?', 2 * HOUR),
      text('h4', SHOP, 'No luck', HOUR, { history_context: { status: 'error' } }),
    ];

    it('arrive in any order and more than once, without bothering anyone', async () => {
      const { id } = await connect();
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: id, userId: agent.userId } });
      await chunk(100, [thread(customer, old[3], old[2])], 2);
      await chunk(55, [thread(customer, old[1], old[0])], 1);
      await chunk(55, [thread(customer, old[1], old[0])], 1); // Meta sends events again

      const { messages, ...c } = await chat(customer);
      expect(messages.map((m) => m.waMessageId)).toEqual(['h1', 'h2', 'h3', 'h4']);
      expect(messages.map((m) => m.direction)).toEqual(['INBOUND', 'OUTBOUND', 'INBOUND', 'OUTBOUND']);
      expect(messages.map((m) => m.status)).toEqual(['DELIVERED', 'READ', 'DELIVERED', 'FAILED']);
      expect(c).toMatchObject({ unreadCount: 0, waitingSince: null, assignment: null, lastMessagePreview: 'No luck' });
      expect(realtime.emitMessageCreated).not.toHaveBeenCalled(); // so no sound or notification
      expect((await row(id)).phoneImport).toMatchObject({ historyState: 'DONE', progress: 100, messages: 4 });
      expect((await numbers.list(owner))[0].phoneApp).toMatchObject({ messages: 4, historyState: 'DONE' });
    });

    it('go under a message that came in first, which still waits for a reply', async () => {
      await connect();
      await inbound('w1', customer, 'Hello?');
      await chunk(100, [thread(customer, ...old)]);
      const c = await chat(customer);
      expect(c.messages.at(-1)!.waMessageId).toBe('w1');
      expect(c).toMatchObject({ unreadCount: 1, lastMessagePreview: 'Hello?' });
      expect(c.waitingSince).toEqual(c.messages.at(-1)!.createdAt);
    });

    it("give a customer's first new message to someone, once", async () => {
      const { id } = await connect();
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: id, userId: agent.userId } });
      await chunk(100, [thread(customer, ...old)]);
      expect((await chat(customer)).assignment).toBeNull();
      await inbound('w1', customer, 'Hello?');
      expect((await chat(customer)).assignment?.userId).toBe(agent.userId);
      // Taken off on purpose: the next message does not undo that.
      await db.conversationAssignment.deleteMany();
      await inbound('w2', customer, 'Anyone?');
      expect((await chat(customer)).assignment).toBeNull();
    });

    it.each(['before', 'after'])('get their photo when it is sent %s the placeholder', async (when) => {
      await connect();
      const placeholder = { from: customer, id: 'h9', timestamp: seconds(DAY), type: 'media_placeholder' };
      const photo = { ...placeholder, type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg', caption: 'This one' } };
      const steps = [() => chunk(100, [thread(customer, placeholder)]), () => on('history', { messages: [photo] })];
      if (when === 'after') await steps[0]();
      else await steps[1]();
      if (when === 'after') {
        expect((await chat(customer)).lastMessagePreview).toContain('Open WhatsApp Business on the phone');
        await steps[1]();
      } else await steps[0]();

      const c = await chat(customer);
      expect(c.messages).toHaveLength(1);
      expect(c.messages[0]).toMatchObject({ type: 'IMAGE', text: 'This one' });
      expect(c).toMatchObject({ unreadCount: 0, waitingSince: null, lastMessagePreview: 'Photo: This one' });
      // Behind the files of new messages, which have no priority number and so go first.
      expect(mediaQueue.add.mock.calls).toEqual([
        ['download', { messageId: c.messages[0].id, mediaId: 'media-1' }, expect.objectContaining({ priority: 10 })],
      ]);
    });

    it.each([
      ['in an envelope', (value: object) => event('history', value)],
      ['on its own, as in Meta’s example', (value: object) => value],
    ])('are marked as declined when the customer says no (%s)', async (_, wrap) => {
      const { id } = await connect();
      const errors = [{ code: 2593109, title: 'History sync is turned off', message: '…' }];
      await deliver(wrap({ messaging_product: 'whatsapp', metadata: metadata(), history: [{ errors }] }));
      expect((await row(id)).phoneImport).toMatchObject({ historyState: 'DECLINED', messages: 0 });
      await inbound('w1', customer, 'New messages still arrive');
      expect(await texts(customer)).toHaveLength(1);
    });

    it('leave out chats whose phone number Meta hides, and our own notes to ourselves', async () => {
      const { id } = await connect();
      const hidden = { context: { user_id: 'BS.1', username: 'someone' }, messages: [text('h1', '', 'hi', DAY)] };
      await chunk(100, [hidden, thread(SHOP, text('h2', SHOP, 'buy milk', DAY)), thread(customer, old[0])]);
      expect(await db.conversation.count({ where: { organizationId: orgId } })).toBe(1);
      expect((await row(id)).phoneImport).toMatchObject({ messages: 1, skippedMessages: 1 });
    });

    it('are refused for numbers that are not on a phone, and from another provider', async () => {
      const { id } = await connect();
      const payload = event('history', { metadata: metadata(), history: [{ metadata: { progress: 100 }, threads: [thread(customer, old[0])] }] });
      await deliver(payload, 'THREESIXTYDIALOG');
      await db.whatsAppNumber.update({ where: { id }, data: { onPhoneApp: false } });
      await deliver(payload);
      await echo('e1', customer, 'hi');
      expect(await db.message.count({ where: { organizationId: orgId } })).toBe(0);
    });

    it('handles thousands of messages in one event', async () => {
      const { id } = await connect();
      const many = Array.from({ length: 3000 }, (_, i) => text(`m${i}`, i % 2 ? SHOP : customer, `message ${i}`, DAY + i * 1000));
      await chunk(100, [thread(customer, ...many)]);
      expect((await row(id)).phoneImport!.messages).toBe(3000);
      expect((await chat(customer)).lastMessagePreview).toBe('message 0');
    });
  });

  // ---------- the phone ----------

  describe('messages sent from the phone', () => {
    const customer = '15550002001';

    it('answer nobody when the phone sent them by itself', async () => {
      await connect();
      await inbound('w1', customer, 'Are you open?', 2000);
      await echo('e1', customer, 'Thanks, we will be right back');
      const { waitingSince, unreadCount, messages } = await chat(customer);
      expect({ waitingSince, unreadCount }).toEqual({ waitingSince: messages[0].createdAt, unreadCount: 1 });
      expect(messages.map((m) => m.isAutomatic)).toEqual([false, true]);
    });

    it('appear once and end the waiting time', async () => {
      await connect();
      await inbound('w1', customer, 'Are you open?', TYPING);
      expect((await chat(customer)).waitingSince).not.toBeNull();
      await echo('e1', `+${customer}`, 'Yes');
      await echo('e1', `+${customer}`, 'Yes');
      const c = await chat(customer);
      expect(c.messages.map((m) => m.text)).toEqual(['Are you open?', 'Yes']);
      expect(c).toMatchObject({ waitingSince: null, unreadCount: 0 });
      expect(c.messages[1]).toMatchObject({ direction: MessageDirection.OUTBOUND, sentByUserId: null, status: 'SENT' });
      expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(2);
    });

    it.each(['before', 'after'])('never double our own message, when it comes back %s Meta answered', async (when) => {
      const { id } = await connect();
      await inbound('w1', customer, 'Are you open?');
      const { id: conversationId } = await chat(customer);
      const { message } = await chats.recordOutboundPlaceholder({
        conversationId, organizationId: orgId, sentByUserId: owner.userId, text: 'Yes',
      });
      if (when === 'before') await echo('e1', customer, 'Yes');
      await chats.markMessageSent(message.id, 'e1');
      if (when === 'after') await echo('e1', customer, 'Yes');
      const c = await chat(customer, id);
      expect(c.messages).toHaveLength(2);
      expect(c.messages[1]).toMatchObject({ id: message.id, waMessageId: 'e1', sentByUserId: owner.userId, status: 'SENT' });
    });

    it('that also came with the older chats are stored once', async () => {
      await connect();
      await echo('e1', customer, 'Hi', HOUR);
      await chunk(100, [thread(customer, text('e1', SHOP, 'Hi', HOUR))]);
      expect(await texts(customer)).toEqual(['Hi']);
    });
  });

  describe('changes to messages', () => {
    const customer = '15550002001';
    const change = (type: 'edit' | 'revoke', original_message_id: string, body?: string) => ({
      from: customer, id: `c${++serial}`, timestamp: seconds(), type,
      [type]: { original_message_id, ...(body ? { message: { type: 'text', text: { body } } } : {}) },
    });
    const outcome = async () => (await chat(customer)).messages.map((m) => [m.waMessageId, m.type, m.text, !!m.editedAt]);

    it('shows the new text of an edited message', async () => {
      await connect();
      await inbound('w1', customer, 'Two pleese');
      await on('messages', { messages: [change('edit', 'w1', 'Two please')] });
      expect(await outcome()).toEqual([['w1', 'TEXT', 'Two please', true]]);
      expect(await chat(customer)).toMatchObject({ lastMessagePreview: 'Two please', unreadCount: 1 });
    });

    it('really removes a deleted message, and nobody has to answer it', async () => {
      await connect();
      await inbound('w1', customer, 'My card number is …');
      await db.message.updateMany({ data: { mediaUrl: 'media/c/file' } });
      await on('messages', { messages: [change('revoke', 'w1')] });
      expect(await outcome()).toEqual([['w1', 'SYSTEM', null, false]]);
      const c = await chat(customer);
      expect(c).toMatchObject({ waitingSince: null, lastMessagePreview: 'This message was deleted' });
      expect(JSON.stringify(c.messages)).not.toContain('card number');
      expect(storage.remove).toHaveBeenCalledWith('media/c/file');
    });

    it('also when the change arrives before the message', async () => {
      await connect();
      await inbound('w0', customer, 'Hello');
      await on('messages', { messages: [change('revoke', 'w1'), change('edit', 'w2', 'Three')] });
      await inbound('w1', customer, 'secret');
      await inbound('w2', customer, 'Tree');
      expect(await outcome()).toEqual([
        ['w0', 'TEXT', 'Hello', false],
        ['w2', 'TEXT', 'Three', true],
        ['w1', 'SYSTEM', null, false], // only its id was kept, so it takes its place when it arrives
      ]);
    });

    it('works the same for messages sent from the phone', async () => {
      await connect();
      await echo('e1', customer, 'At tree');
      const fromPhone = (type: 'edit' | 'revoke', body?: string) => ({ ...change(type, 'e1', body), from: SHOP, to: customer });
      await on('smb_message_echoes', { message_echoes: [fromPhone('edit', 'At three')] });
      expect(await outcome()).toEqual([['e1', 'TEXT', 'At three', true]]);
      await on('smb_message_echoes', { message_echoes: [fromPhone('revoke')] });
      await on('smb_message_echoes', { message_echoes: [fromPhone('edit', 'too late')] });
      expect(await outcome()).toEqual([['e1', 'SYSTEM', null, true]]);
    });

    it('sends people to the phone for a message Meta does not hand over, which still waits', async () => {
      await connect();
      const errors = [{ code: 131060, title: 'This message is currently unavailable.' }];
      await on('messages', { messages: [{ from: customer, id: 'w1', timestamp: seconds(), type: 'unsupported', errors }] });
      const c = await chat(customer);
      expect(c.lastMessagePreview).toBe('Open WhatsApp Business on the phone to see this message');
      expect(c.waitingSince).not.toBeNull();
    });
  });

  describe("names in the phone's contact list", () => {
    const customer = '15550002001';
    const shown = async () => {
      const [found] = (await chats.list(owner, { page: 1, limit: 10 } as ListConversationsQueryDto)).data;
      return found.contact;
    };
    const sync = (...state_sync: object[]) => on('smb_app_state_sync', { state_sync });

    it('are added, changed and removed, and the newest change wins', async () => {
      const { id } = await connect();
      await sync(name(`+${customer}`, 'Mia from the gym', DAY), name('15550002002', 'Nobody yet', DAY));
      expect((await row(id)).phoneImport).toMatchObject({ contactsState: 'DONE' });
      const names = async () => (await numbers.list(owner))[0].phoneApp!.names; // only of people with a chat
      expect(await names()).toBe(0);
      expect(await db.contact.count({ where: { organizationId: orgId } })).toBe(0); // a name is not a chat

      await inbound('w1', customer, 'Hi'); // the name was there before the chat
      expect(await shown()).toMatchObject({ name: null, phoneBookName: 'Mia from the gym', profileName: 'Their own name' });
      await sync(name(customer, 'Mia Example', HOUR));
      await sync(name(customer, 'Older name', 2 * HOUR));
      expect((await shown()).phoneBookName).toBe('Mia Example');
      expect(await names()).toBe(1);
      await sync(name(customer, null, 0));
      await sync(name(customer, 'Mia Example', HOUR)); // sent again
      expect((await shown()).phoneBookName).toBeNull();
      expect(await names()).toBe(0);
    });

    it('never replace a name set here, stay with their own number, and can be searched', async () => {
      const first = await connect();
      await inbound('w1', customer, 'Hi');
      await db.contact.updateMany({ data: { name: 'Set by the team' } });
      await sync(name(customer, 'Gym Mia'));
      expect(await shown()).toMatchObject({ name: 'Set by the team', phoneBookName: 'Gym Mia' });
      const found = await chats.list(owner, { page: 1, limit: 10, q: 'gym' } as ListConversationsQueryDto);
      expect(found.data).toHaveLength(1);

      waba = `7${++serial}`;
      phoneId = `9${++serial}`;
      const second = await connectPhone({
        organizationId: orgId, wabaId: waba, phoneNumberId: phoneId,
        code: onboard({ id: phoneId, display_phone_number: '+1 555-000-3000' }),
      });
      await inbound('w2', customer, 'Hi, other number');
      expect((await chat(customer, second.id)).phoneBookName).toBeNull();
      expect((await chat(customer, first.id)).phoneBookName).toBe('Gym Mia');
    });
  });

  // ---------- found by the review of the first version ----------

  describe('nobody who is waiting is forgotten', () => {
    const customer = '15550002001';
    const staff = (id: string) =>
      db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: id, userId: agent.userId } });

    it('a customer who waited before the number was connected again still waits', async () => {
      await connect();
      await inbound('w1', customer, 'Is anybody there?');
      const { waitingSince } = await chat(customer);
      await db.message.updateMany({ data: { createdAt: new Date(Date.now() - 5000) } });
      const { id: conversationId } = await chat(customer);
      await chats.refreshWaiting(conversationId);
      await connect();
      await chunk(50, [thread(customer, text('h1', customer, 'an old question', DAY))]);
      expect(waitingSince).not.toBeNull();
      expect((await chat(customer)).waitingSince).toEqual(new Date((await chat(customer)).messages.at(-1)!.createdAt));
      // Unless the older messages show that somebody answered on the phone, even with more from the customer after it.
      await chunk(100, [thread(customer, text('h2', SHOP, 'Yes!', 3000), text('h3', customer, 'thanks', 2000))]);
      expect((await chat(customer)).waitingSince).toBeNull();
    });

    it('a new message that the import brought first is still new', async () => {
      const { id } = await connect();
      await staff(id);
      await chunk(100, [thread(customer, text('h1', customer, 'old', DAY), text('w1', customer, 'Hello?'))]);
      expect(await chat(customer)).toMatchObject({ unreadCount: 0, assignment: null });
      await inbound('w1', customer, 'Hello?');
      await inbound('w1', customer, 'Hello?');
      const c = await chat(customer);
      expect(c.messages).toHaveLength(2);
      expect(c).toMatchObject({ unreadCount: 1, assignment: { userId: agent.userId } });
      expect(c.waitingSince).toEqual(c.messages[1].createdAt);
      expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
    });

    it('a reply from the phone that the import brought first still marks the chat as read', async () => {
      await connect();
      await inbound('w1', customer, 'Hello?', TYPING);
      await chunk(100, [thread(customer, text('e1', SHOP, 'Hi!'))]);
      await echo('e1', customer, 'Hi!');
      expect(await chat(customer)).toMatchObject({ unreadCount: 0, waitingSince: null });
      expect(await texts(customer)).toHaveLength(2);
      expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(2);
    });
  });

  describe('a deleted message whose chat does not exist yet', () => {
    const customer = '15550002001';
    const change = (type: 'edit' | 'revoke', original: string, body?: string) => ({
      from: customer, id: `c${++serial}`, timestamp: seconds(), type,
      [type]: { original_message_id: original, ...(body ? { message: { type: 'text', text: { body } } } : {}) },
    });

    it.each(['older chats', 'the message itself'])('stays deleted when %s come later', async (what) => {
      await connect();
      await on('messages', { messages: [change('revoke', 'w1')] });
      expect(await db.conversation.count({ where: { organizationId: orgId } })).toBe(0);
      if (what === 'older chats') await chunk(100, [thread(customer, text('w1', customer, 'my secret'))]);
      else await inbound('w1', customer, 'my secret');
      const c = await chat(customer);
      expect(c.messages.map((m) => [m.type, m.text])).toEqual([['SYSTEM', null]]);
      expect(c).toMatchObject({ waitingSince: null, unreadCount: 0 });
      expect(JSON.stringify([c, realtime.emitMessageCreated.mock.calls])).not.toContain('secret');
    });

    it('and does not call anybody back to a chat that was dealt with', async () => {
      await connect();
      await inbound('w0', customer, 'Hello');
      await db.conversation.updateMany({ data: { status: 'RESOLVED', unreadCount: 0 } });
      await on('messages', { messages: [change('revoke', 'w1')] });
      mediaQueue.add.mockClear();
      await on('messages', { messages: [{ from: customer, id: 'w1', timestamp: seconds(), type: 'image', image: { id: 'file-1', caption: 'secret' } }] });
      expect(await chat(customer)).toMatchObject({
        status: 'RESOLVED', unreadCount: 0, waitingSince: null, lastMessagePreview: 'This message was deleted',
      });
      expect(mediaQueue.add).not.toHaveBeenCalled();
    });

    it('and an edited one keeps its newer text', async () => {
      await connect();
      await on('messages', { messages: [change('edit', 'w1', 'Three')] });
      await chunk(100, [thread(customer, text('w1', customer, 'Tree'))]);
      expect(await texts(customer)).toEqual(['Three']);
    });
  });

  describe('events about the account', () => {
    const accountEvent = (reason = 'ACCOUNT_DISCONNECTED') => ({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'our-own-business',
        time: Number(seconds()),
        changes: [{ field: 'account_update', value: { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba }, disconnection_info: { reason } } }],
      }],
    });

    it('about a number we do not have leave ours connected', async () => {
      const { id } = await connect(); // the only one we know in an account with more numbers
      await deliver(accountEvent());
      expect((await row(id)).isConnected).toBe(true);
    });

    it('never make live messages wait for an answer from Meta', async () => {
      await connect();
      const code = onboard({ id: '555779', display_phone_number: '+1 555-000-3000' });
      await connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: '555779', code });
      meta.calls = [];
      for (const part of liveParts(accountEvent())) await live.process({ data: part, attemptsMade: 0, opts: {} } as never);
      expect(meta.calls).toEqual([]);
    });

    it('without an account id do not touch anybody', async () => {
      const { id } = await connect();
      meta.endAccess(waba);
      const payload = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'account_update', value: { event: 'ACCOUNT_DELETED' } }] }] };
      await deliver(payload);
      expect((await row(id)).isConnected).toBe(true);
    });
  });

  it('deleting a workspace stops the events of all its numbers, and only of those', async () => {
    await connect();
    const code = onboard({ id: '555778', display_phone_number: '+1 555-000-3000' });
    await connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: '555778', code });
    const mine = waba;
    waba = `7${++serial}`;
    phoneId = `9${++serial}`;
    const other = await organization();
    await connectPhone({
      organizationId: other, wabaId: waba, phoneNumberId: phoneId,
      code: onboard({ id: phoneId, display_phone_number: '+1 555-000-4000' }),
    });
    await orgs.delete(owner, 'password', '127.0.0.1');
    expect(meta.accounts.get(mine)!.subscribed).toBe(false);
    expect(meta.accounts.get(waba)!.subscribed).toBe(true);
    expect(await db.whatsAppNumber.count({ where: { organizationId: orgId } })).toBe(0);
  });

  describe('the rest of the contact list', () => {
    const customer = '15550002001';
    const stranger = '15550002002';
    const sync = (...state_sync: object[]) => on('smb_app_state_sync', { state_sync });
    const held = async () => (await db.heldPhoneName.findMany({ orderBy: { waId: 'asc' } })).map((h) => h.waId);
    const both = () => sync(name(customer, 'Gym Mia', DAY), name(stranger, 'Secret Friend', DAY));
    const nameOf = async (waId: string) => (await chat(waId)).phoneBookName;
    const declined = () => on('history', { history: [{ errors: [{ code: 2593109 }] }] });
    const in48 = 48 * HOUR;

    it('waits for the older chats, 48 hours at most, and never longer when it comes again', async () => {
      const { id } = await connect();
      await both();
      const { startedAt } = (await row(id)).phoneImport!;
      const until = async () => (await db.heldPhoneName.findMany()).map((h) => h.expiresAt.getTime() - startedAt.getTime());
      expect(await until()).toEqual([in48, in48]);
      await db.heldPhoneName.updateMany({ data: { expiresAt: new Date(startedAt.getTime() + HOUR) } });
      await sync(name(customer, 'Mia Example'));
      expect(await until()).toEqual([HOUR, HOUR]);
    });

    it('goes one hour after the import is done, but chats keep their names', async () => {
      await connect();
      await both();
      await chunk(100, [thread(customer, text('h1', customer, 'Hi', DAY))]);
      expect(await nameOf(customer)).toBe('Gym Mia');
      const [{ expiresAt }] = await db.heldPhoneName.findMany();
      expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + HOUR);
      expect(await held()).toHaveLength(2);
      await db.heldPhoneName.updateMany({ data: { expiresAt: new Date() } });
      await imports.sweep();
      expect(await held()).toEqual([]);
      expect(await nameOf(customer)).toBe('Gym Mia');
    });

    it('goes at once when the customer shares no older chats, after existing and live chats got their names', async () => {
      await connect();
      await inbound('w1', customer, 'Hi');
      await both();
      await inbound('w2', '15550002003', 'No name in the phone');
      await declined();
      expect(await held()).toEqual([]);
      expect(await nameOf(customer)).toBe('Gym Mia');
      // Afterwards only for people who have a chat.
      await sync(name(customer, 'Mia Example'), name(stranger, 'Secret Friend'));
      expect(await nameOf(customer)).toBe('Mia Example');
      expect(await held()).toEqual([]);
      await inbound('w3', stranger, 'Hello');
      expect(await nameOf(stranger)).toBeNull();
    });

    it('gives a chat its name when they come at nearly the same time, before "declined"', async () => {
      await connect();
      await both();
      await inbound('w1', customer, 'Hi');
      await declined();
      expect(await nameOf(customer)).toBe('Gym Mia');
    });

    it.each(['disconnecting', 'an end on the phone', 'giving up', 'a stop by Meta', 'deleting'])('goes at once after %s', async (how) => {
      const { id } = await connect();
      await both();
      if (how === 'disconnecting') await phoneApp.disconnect(orgId, id);
      if (how === 'an end on the phone') {
        meta.endAccess(waba);
        await deliver(event('account_update', { event: 'ACCOUNT_DELETED' }));
      }
      if (how === 'giving up') {
        const started = new Date(Date.now() - DAY - HOUR);
        await db.phoneImport.updateMany({ data: { startedAt: started, historyState: 'WAITING', nextTryAt: new Date(0) } });
        await imports.sweep();
      }
      if (how === 'a stop by Meta') {
        await db.phoneImport.updateMany({ data: { startedAt: new Date(Date.now() - DAY - HOUR) } });
        await imports.sweep();
      }
      if (how === 'deleting') await numbers.remove(orgId, id);
      expect(await held()).toEqual([]);
    });

    it('is deleted in time even when the import hangs or the server was down', async () => {
      const { id } = await connect();
      await both();
      // As left by a crash: still "running", and nothing else will ever happen to it.
      const started = new Date(Date.now() - in48 - 1000);
      await db.phoneImport.updateMany({ data: { startedAt: started, historyState: 'RUNNING', lastEventAt: new Date(), holdUntil: new Date(started.getTime() + in48) } });
      await db.heldPhoneName.updateMany({ data: { expiresAt: new Date(started.getTime() + in48) } });
      await inbound('w1', customer, 'Hi');
      expect(await nameOf(customer)).toBeNull(); // too late, even before the sweep
      await new PhoneImportService(db as never, chats, realtime as never, {} as never, {} as never).sweep();
      expect(await held()).toEqual([]);
      expect((await row(id)).phoneImport!.historyState).toBe('RUNNING');
      await both();
      expect(await held()).toEqual([]);
      expect(await nameOf(customer)).toBe('Gym Mia');
    });

    it('a name removed on the phone cannot come back with an older event', async () => {
      await connect();
      await inbound('w1', customer, 'Hi');
      await sync(name(customer, 'Gym Mia', HOUR));
      await sync(name(customer, null, 60_000));
      await sync(name(customer, 'Gym Mia', HOUR));
      expect(await nameOf(customer)).toBeNull();
      expect((await chat(customer)).phoneBookNameAt).not.toBeNull();
      // Also when it was removed before there was a chat.
      await sync(name(stranger, null, 60_000), name(stranger, 'Secret Friend', HOUR));
      await inbound('w2', stranger, 'Hi');
      await sync(name(stranger, 'Secret Friend', HOUR));
      expect(await nameOf(stranger)).toBeNull();
    });
  });

  describe('when Meta breaks off its answer', () => {
    it('a connected number stays connected, and the event is tried again', async () => {
      const { id } = await connect();
      meta.cutOff = phoneId;
      const value = { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba } };
      await expect(deliver(event('account_update', value))).rejects.toThrow(/did not answer/);
      expect((await row(id)).isConnected).toBe(true);
    });

    it('a number in the phone app does not get in by the other signup', async () => {
      env.EMBEDDED_SIGNUP_ENABLED = true;
      const params = { organizationId: orgId, wabaId: waba, phoneNumberId: phoneId };
      const signup = () => embeddedSignup.connect({ ...params, code: onboard() });
      await expect(signup()).rejects.toThrow(/used in the WhatsApp Business app/);
      for (const cutOff of [phoneId, 'phone_numbers']) {
        meta.cutOff = cutOff;
        await expect(signup()).rejects.toThrow(/did not answer/);
      }
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
      expect(await db.whatsAppNumber.count()).toBe(0);
    });

    it("Meta's other signup asks for messages only once the number is saved", async () => {
      env.EMBEDDED_SIGNUP_ENABLED = true;
      const code = () => onboard({ id: phoneId, display_phone_number: '+1 555-000-1000', is_on_biz_app: false });
      const signup = () => embeddedSignup.connect({ organizationId: orgId, wabaId: waba, phoneNumberId: phoneId, code: code() });
      const qr = { organizationId: orgId, provider: 'UNOFFICIAL' as const, displayName: 'Shop phone', displayPhone: '+15550001000', phoneNumberId: `s${++serial}`, accessToken: 't' };
      const { id } = await db.whatsAppNumber.create({ data: qr });
      await expect(signup()).rejects.toThrow('already in your numbers');
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
      await db.whatsAppNumber.delete({ where: { id } });
      meta.broken = { path: 'subscribed_apps', status: 403, code: 200 };
      await expect(signup()).rejects.toThrow('Could not subscribe');
      expect(await db.whatsAppNumber.count()).toBe(0);
      meta.broken = null;
      expect((await signup()).isConnected).toBe(true);
      expect(meta.accounts.get(waba)!.subscribed).toBe(true);
    });

    it("Meta's other signup ends what Meta may have started when it fails, or the number is deleted meanwhile", async () => {
      env.EMBEDDED_SIGNUP_ENABLED = true;
      const signup = () => embeddedSignup.connect({
        organizationId: orgId, wabaId: waba, phoneNumberId: phoneId,
        code: onboard({ id: phoneId, display_phone_number: '+1 555-000-1000', is_on_biz_app: false }),
      });
      const stopped = jest.spyOn(phoneApp, 'stopAfterDelete');
      const post = `POST /${waba}/subscribed_apps`;
      // Meta starts, but its answer gets lost.
      during(post, async () => {
        meta.accounts.get(waba)!.subscribed = true;
        meta.broken = { path: 'subscribed_apps', status: 500 };
      });
      const failing = signup();
      await expect(failing.finally(() => (meta.broken = null))).rejects.toThrow('did not answer');
      await stopped.mock.results[0].value;
      expect([await db.whatsAppNumber.count(), meta.accounts.get(waba)!.subscribed]).toEqual([0, false]);

      during(post, async () => deleteNumber((await db.whatsAppNumber.findFirstOrThrow()).id));
      await expect(signup()).rejects.toThrow(NotFoundException);
      await Promise.all(stopped.mock.results.map((r) => r.value));
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
      stopped.mockRestore();
    });

    it('a number Meta limits for a moment is not taken for a disconnected one', async () => {
      const { id } = await connect();
      meta.broken = { path: phoneId, status: 400, code: 80007 };
      const value = { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba } };
      await expect(deliver(event('account_update', value))).rejects.toThrow(/did not answer/);
      expect((await row(id)).isConnected).toBe(true);
    });
  });

  describe('a deletion that fails in the database', () => {
    const subscribed = () => meta.accounts.get(waba)!.subscribed;

    it.each(['number', 'workspace'])('leaves a %s that says it is not connected, and can be connected or deleted again', async (what) => {
      const { id } = await connect();
      const remove = () => (what === 'number' ? deleteNumber(id) : orgs.delete(owner, 'password', '127.0.0.1'));
      files.markChats.mockRejectedValueOnce(new Error('database is down'));
      await expect(remove()).rejects.toThrow('database is down');
      expect(subscribed()).toBe(false);
      expect(await row(id)).toMatchObject({ isConnected: false, unlinkReason: 'HERE' });

      files.markChats.mockRejectedValueOnce(new Error('database is down'));
      await expect(remove()).rejects.toThrow('database is down');
      expect(await phoneApp.reconnect(orgId, id)).toBe(true);
      expect(subscribed()).toBe(true);
      expect((await row(id)).isConnected).toBe(true);
      await inbound('w1', '15550002001', 'Hello');
      expect(await texts('15550002001')).toEqual(['Hello']);

      await remove();
      expect(subscribed()).toBe(false);
      expect(await db.whatsAppNumber.count({ where: { id } })).toBe(0);
    });

    it('does not reach Meta when not even the number can be marked', async () => {
      const { id } = await connect();
      for (const remove of [() => deleteNumber(id), () => orgs.delete(owner, 'password', '127.0.0.1')]) {
        const mark = jest.spyOn(numbers, 'setLink').mockRejectedValueOnce(new Error('database is down'));
        await expect(remove()).rejects.toThrow('database is down');
        mark.mockRestore();
        expect(subscribed()).toBe(true);
        expect((await row(id)).isConnected).toBe(true);
      }
    });

    it('"Reconnect" subscribes again, also when the number only looks connected', async () => {
      const { id } = await connect();
      meta.accounts.get(waba)!.subscribed = false;
      expect(await phoneApp.reconnect(orgId, id)).toBe(true);
      expect(subscribed()).toBe(true);
      meta.broken = { path: 'subscribed_apps', status: 503 };
      await expect(phoneApp.reconnect(orgId, id)).rejects.toThrow(/did not answer/);
    });
  });

  // Meta: .../business-messaging/whatsapp/business-scoped-user-ids
  const hiddenPerson = { user_id: 'US.1', profile: { username: 'someone' } };
  const hiddenText = (id: string, body: string, more = {}) => ({
    from_user_id: 'US.1', id, timestamp: seconds(), type: 'text', text: { body }, ...more,
  });
  const aside = async () =>
    (await db.messageWithoutNumber.findMany({ where: { organizationId: orgId }, orderBy: { waMessageId: 'asc' } })).map((m) => m.waMessageId);

  describe('a customer whose phone number Meta leaves out', () => {
    const customer = '15550002001';
    const hiddenChange = (id: string, type: 'edit' | 'revoke', original_message_id: string, body?: string) => ({
      from_user_id: 'US.1', id, timestamp: seconds(), type,
      [type]: { original_message_id, ...(body ? { message: { type: 'text', text: { body } } } : {}) },
    });
    const send = (...messages: object[]) => on('messages', { contacts: [hiddenPerson], messages });

    it('keeps the message once, complete, and for no longer than other events', async () => {
      await connect();
      await send(hiddenText('h1', 'Hello'));
      await send(hiddenText('h1', 'Hello'));
      const [row, ...more] = await db.messageWithoutNumber.findMany({ where: { organizationId: orgId } });
      expect(more).toEqual([]);
      expect(row.data).toMatchObject({
        metadata: metadata(), contacts: [hiddenPerson], messages: [{ id: 'h1', from_user_id: 'US.1', text: { body: 'Hello' } }],
      });
      expect(await db.conversation.count({ where: { organizationId: orgId } })).toBe(0);

      const none = { add: jest.fn().mockResolvedValue(null) } as never;
      const inbox = new WebhookInboxService(db as never, none, none, none, config);
      await db.messageWithoutNumber.updateMany({ data: { receivedAt: new Date(Date.now() - 29 * DAY) } });
      await inbox.sweep();
      expect(await aside()).toEqual(['h1']);
      await db.messageWithoutNumber.updateMany({ data: { receivedAt: new Date(Date.now() - 31 * DAY) } });
      await inbox.sweep();
      expect(await aside()).toEqual([]);
    });

    it("does not take Meta's notice of a new user id for a message", async () => {
      await connect();
      const notice = {
        type: 'system', timestamp: seconds(),
        system: { type: 'user_changed_user_id', user_id: 'US.2', previous_user_id: 'US.1', body: 'changed' },
      };
      await send(
        { ...notice, id: 's1', from_user_id: 'US.2' },
        { ...notice, id: 's2', from: customer, from_user_id: 'US.2' },
        text('w1', customer, 'one'),
      );
      expect(await aside()).toEqual([]);
      expect((await chat(customer)).messages.map((m) => m.waMessageId)).toEqual(['w1']);
    });

    it('goes with the number', async () => {
      const { id } = await connect();
      await send(hiddenText('h1', 'Hello'));
      await db.whatsAppNumber.delete({ where: { id } });
      expect(await aside()).toEqual([]);
    });

    it('sets aside edits and messages sent from the phone, but not reactions, in the middle of others', async () => {
      await connect();
      const echoOf = (id: string, more: object) => text(id, SHOP, id, 0, more);
      await send(
        text('w1', customer, 'one'),
        { ...hiddenText('h1', ''), type: 'reaction', reaction: { message_id: 'e9', emoji: '👍' }, text: undefined },
        hiddenChange('h2', 'edit', 'h0', 'changed'),
        text('w2', customer, 'two'),
      );
      await on('smb_message_echoes', {
        contacts: [hiddenPerson],
        message_echoes: [echoOf('e1', { to: customer }), echoOf('h3', { to_user_id: 'US.1' }), echoOf('e2', { to: customer })],
      });
      expect((await chat(customer)).messages.map((m) => m.waMessageId).sort()).toEqual(['e1', 'e2', 'w1', 'w2']);
      expect(await aside()).toEqual(['h2', 'h3']);
      const sent = await db.messageWithoutNumber.findFirstOrThrow({ where: { waMessageId: 'h3' } });
      expect(sent.data).toMatchObject({ contacts: [hiddenPerson], message_echoes: [{ id: 'h3', to_user_id: 'US.1' }] });
    });

    it('still changes and deletes messages we have, and takes their status', async () => {
      await connect();
      await send(text('w1', customer, 'Two pleese'), text('w2', customer, 'secret'));
      await echo('e1', customer, 'Sure');
      await send(hiddenChange('c1', 'edit', 'w1', 'Two please'), hiddenChange('c2', 'revoke', 'w2'));
      await on('messages', {
        contacts: [hiddenPerson],
        statuses: [{ id: 'e1', status: 'read', timestamp: seconds(), recipient_user_id: 'US.1' }],
      });
      const found = Object.fromEntries((await chat(customer)).messages.map((m) => [m.waMessageId, [m.text, m.status]]));
      expect(found).toMatchObject({ w1: ['Two please', expect.anything()], w2: [null, expect.anything()], e1: ['Sure', 'READ'] });
      expect(await aside()).toEqual([]);
    });

    it.each([['after', false], ['before', true]])('keeps nothing of a message deleted %s it came', async (_when, first) => {
      await connect();
      const deletion = hiddenChange('h3', 'revoke', 'h1');
      const kept = [hiddenText('h1', 'secret'), hiddenChange('h2', 'edit', 'h1', 'secret too')];
      await send(...(first ? [deletion, ...kept] : [...kept, deletion]));
      expect(await aside()).toEqual([]);
    });
  });

  describe('reactions', () => {
    const customer = '15550002001';
    const react = (id: string, message_id: string, emoji?: string, ago = 0, more: object = { from: customer }) => ({
      id, timestamp: seconds(ago), type: 'reaction', reaction: { message_id, ...(emoji ? { emoji } : {}) }, ...more,
    });
    const send = (...messages: object[]) => on('messages', { messages });
    const shown = async (id: string) => {
      const { customerReaction, ownReaction } = await db.message.findFirstOrThrow({ where: { waMessageId: id } });
      return [customerReaction, ownReaction];
    };

    it('appear on their message, change, and go, without touching a chat that was dealt with', async () => {
      await connect();
      await inbound('w1', customer, 'Thanks');
      await db.conversation.updateMany({ data: { customerWroteAt: new Date(Date.now() - 23 * HOUR) } });
      await echo('e1', customer, 'You are welcome');
      const { id } = await chat(customer);
      await chats.updateStatus(owner, id, 'RESOLVED');
      const before = await db.conversation.findUniqueOrThrow({ where: { id } });
      jest.clearAllMocks();

      await send(react('r1', 'e1', '👍', 60_000));
      expect(await shown('e1')).toEqual(['👍', null]);
      const [, , payload] = realtime.emitMessageUpdated.mock.calls[0];
      expect(payload.message).toMatchObject({ customerReaction: '👍', text: 'You are welcome' });
      await send(react('r2', 'e1', '❤️', 30_000));
      expect(await shown('e1')).toEqual(['❤️', null]);
      await send(react('r1', 'e1', '👍', 60_000)); // an old event again
      expect(await shown('e1')).toEqual(['❤️', null]);
      await send(react('r3', 'e1', undefined, 10_000));
      expect(await shown('e1')).toEqual([null, null]);
      await send(react('r2', 'e1', '❤️', 30_000)); // older than taking it back
      expect(await shown('e1')).toEqual([null, null]);

      expect(await db.conversation.findUniqueOrThrow({ where: { id } })).toEqual(before);
      expect(await db.message.count({ where: { conversationId: id } })).toBe(2);
      expect(realtime.emitMessageCreated).not.toHaveBeenCalled();
      expect(realtime.emitConversationUpdated).not.toHaveBeenCalled();
    });

    it('come from both sides, also when Meta leaves out the phone number', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      await send(react('r1', 'w1', '😂', 0, { from_user_id: 'US.1' }));
      await on('smb_message_echoes', { message_echoes: [react('r2', 'w1', '🙏', 0, { from: SHOP, to: customer })] });
      expect(await shown('w1')).toEqual(['😂', '🙏']);
      expect(await aside()).toEqual([]);
    });

    it('are ignored without their message, on another number, or when they are not an emoji', async () => {
      const mine = await connect();
      await inbound('w1', customer, 'Hello');
      const elsewhere = await db.whatsAppNumber.create({
        data: { organizationId: orgId, displayName: 'N', displayPhone: '+1', phoneNumberId: `x${++serial}`, accessToken: 't' },
      });
      expect(await chats.setReaction(elsewhere, 'w1', { from: 'customer', emoji: '👍', at: new Date() })).toBeNull();
      await send(react('r1', 'unknown', '👍'), react('r2', 'w1', 'Click here'), { ...react('r3', 'w1'), reaction: undefined });
      expect(await shown('w1')).toEqual([null, null]);
      expect(await db.message.count({ where: { conversation: { whatsappNumberId: mine.id } } })).toBe(1);
      expect(await db.conversation.count({ where: { organizationId: orgId } })).toBe(1);
    });

    const kept = () => db.earlyReaction.count({ where: { organizationId: orgId } });

    it('that come before their message appear with it, the newest of each side', async () => {
      await connect();
      await send(react('r2', 'w1', '❤️', 30_000), react('r1', 'w1', '👍', 60_000), react('r3', 'w2', '😂', 20_000));
      await on('smb_message_echoes', { message_echoes: [react('r4', 'w1', '🙏', 5000, { from: SHOP, to: customer })] });
      expect(await kept()).toBe(3);
      expect(realtime.emitMessageUpdated).not.toHaveBeenCalled();
      await inbound('w1', customer, 'Hello');
      expect(await shown('w1')).toEqual(['❤️', '🙏']);
      expect(realtime.emitMessageCreated.mock.calls[0][2].message).toMatchObject({ customerReaction: '❤️', ownReaction: '🙏' });
      // Taken back again before the second one came. A message that never comes is forgotten.
      await send(react('r5', 'w2', undefined, 10_000));
      await inbound('w2', customer, 'Again');
      expect(await shown('w2')).toEqual([null, null]);
      expect(await kept()).toBe(0);
      await send(react('r6', 'never', '👍'));
      await imports.sweep();
      expect(await kept()).toBe(1);
      await db.earlyReaction.updateMany({ data: { expiresAt: new Date() } });
      await imports.sweep();
      expect(await kept()).toBe(0);
    });

    it('that come before their message belong to one number only, and go with it', async () => {
      const { id } = await connect();
      await send(react('r1', 'w1', '👍'));
      const other = await organization();
      const elsewhere = await db.whatsAppNumber.create({
        data: { organizationId: other, displayName: 'N', displayPhone: '+1', phoneNumberId: `x${++serial}`, accessToken: 't' },
      });
      const contact = await db.contact.create({ data: { organizationId: other, waId: customer } });
      const theirs = await db.conversation.create({ data: { organizationId: other, whatsappNumberId: elsewhere.id, contactId: contact.id } });
      const { message } = await chats.recordInboundMessage({
        conversationId: theirs.id, organizationId: other, waMessageId: 'w1', type: 'TEXT', text: 'Theirs', timestamp: new Date(),
      });
      await chats.applyEarlyReactions({ whatsappNumberId: elsewhere.id, waMessageId: 'w1' });
      expect((await db.message.findUniqueOrThrow({ where: { id: message.id } })).customerReaction).toBeNull();
      expect(await kept()).toBe(1);
      await numbers.remove(orgId, id);
      expect(await kept()).toBe(0);
    });

    it('that come before the older chats appear when a later piece brings the message', async () => {
      await connect();
      await chunk(50, [thread(customer, text('o9', customer, 'Newer', DAY), react('o2', 'o1', '👍', 2 * DAY, { from: SHOP }))]);
      await chunk(100, [thread(customer, text('o1', customer, 'Old', 3 * DAY))], 2);
      expect(await shown('o1')).toEqual([null, '👍']);
      expect(await kept()).toBe(0);
    });

    it('are not lost when message and reaction are handled at the same moment', async () => {
      await connect();
      for (let i = 0; i < 25; i++) {
        await Promise.all([inbound(`t${i}`, customer, 'x'), send(react(`tr${i}`, `t${i}`, '👍'))]);
        expect(await shown(`t${i}`)).toEqual(['👍', null]);
      }
      expect(await kept()).toBe(0);
    });

    it('of a customer who is faster than the answer to our own send are shown too', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      const { id: conversationId } = await chat(customer);
      const { message } = await chats.recordOutboundPlaceholder({ conversationId, organizationId: orgId, sentByUserId: owner.userId, text: 'Hi' });
      await send(react('r1', 'sent1', '👍'));
      expect(await chats.markMessageSent(message.id, 'sent1')).toMatchObject({ status: 'SENT', customerReaction: '👍' });
    });

    it('of the same second: taking back wins, and a change is still a change', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      const timestamp = seconds(5000);
      const same = (id: string, emoji?: string) => ({ ...react(id, 'w1', emoji), timestamp });
      await send(same('r1', '👍'), same('r2', '❤️'));
      expect(await shown('w1')).toEqual(['❤️', null]);
      await send(same('r3'), same('r1', '👍')); // the first one comes again
      expect(await shown('w1')).toEqual([null, null]);
      // The same before the message is there.
      const early = (id: string, emoji?: string) => ({ ...react(id, 'w2', emoji), timestamp });
      await send(early('r4'), early('r5', '👍'));
      await inbound('w2', customer, 'Again');
      expect(await shown('w2')).toEqual([null, null]);
    });

    it('taken back in the same second, while the first one is being shown, are taken back', async () => {
      await connect();
      const timestamp = seconds(5000);
      const early = (id: string, emoji?: string) => ({ ...react(id, 'w1', emoji), timestamp });
      await send(early('r1', '👍'));
      type Put = { putReaction: (...args: unknown[]) => Promise<unknown> };
      const putReaction = (chats as unknown as Put).putReaction.bind(chats);
      const spy = jest.spyOn(chats as unknown as Put, 'putReaction').mockImplementationOnce(async (...args) => {
        const put = await putReaction(...args);
        await db.earlyReaction.updateMany({ data: { emoji: null } }); // the other event has only got this far
        return put;
      });
      await inbound('w1', customer, 'Hello');
      spy.mockRestore();
      expect(await kept()).toBe(1);
      await chats.applyEarlyReactions({ waMessageId: 'w1' }); // what the other event does next
      expect(await shown('w1')).toEqual([null, null]);
      expect(await kept()).toBe(0);
    });

    it('are compared in whole seconds, so a finer time of ours does not hide a change from the phone', async () => {
      const number = await connect();
      await inbound('w1', customer, 'Hello');
      const timestamp = seconds(5000);
      const at = new Date(Number(timestamp) * 1000 + 700);
      for (const id of ['w1', 'w2']) {
        await chats.setReaction({ id: number.id, organizationId: orgId }, id, { from: 'own', emoji: '👍', at });
        const change = { ...react(`p-${id}`, id, '❤️', 0, { from: SHOP, to: customer }), timestamp };
        await on('smb_message_echoes', { message_echoes: [change] });
      }
      await inbound('w2', customer, 'Again'); // its reactions came first
      expect([await shown('w1'), await shown('w2')]).toEqual([[null, '❤️'], [null, '❤️']]);
      const { ownReactionAt } = await db.message.findFirstOrThrow({ where: { waMessageId: 'w1' } });
      expect(ownReactionAt).toEqual(new Date(Number(timestamp) * 1000));
    });

    it('with a time that is still to come do not block later ones', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      await send(react('r1', 'w1', '👍', -DAY));
      expect(await shown('w1')).toEqual(['👍', null]);
      const { customerReactionAt } = await db.message.findFirstOrThrow({ where: { waMessageId: 'w1' } });
      expect(customerReactionAt!.getTime()).toBeLessThanOrEqual(Date.now());
      await sleep(1100);
      await send(react('r2', 'w1', '❤️'));
      expect(await shown('w1')).toEqual(['❤️', null]);
    });

    it('go with a deleted message, and do not come back', async () => {
      await connect();
      await inbound('w1', customer, 'secret');
      await send(react('r1', 'w1', '👍', 5000));
      await send({ from: customer, id: 'c1', timestamp: seconds(), type: 'revoke', revoke: { original_message_id: 'w1' } });
      await send(react('r2', 'w1', '❤️'));
      expect(await shown('w1')).toEqual([null, null]);
    });

    it('in older chats belong to their message too', async () => {
      await connect();
      await chunk(100, [thread(customer,
        text('o1', customer, 'Old', 3 * DAY), react('o2', 'o1', '👍', 2 * DAY, { from: SHOP }), react('o3', 'gone', '👍', 2 * DAY),
      )]);
      expect(await shown('o1')).toEqual([null, '👍']);
      const found = await chat(customer);
      expect(found.messages.map((m) => m.waMessageId)).toEqual(['o1']);
      expect((await row(found.whatsappNumberId)).phoneImport).toMatchObject({ skippedMessages: 0 });
    });

    it('stored before this was built say what they were', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      const { id: conversationId } = await chat(customer);
      const metadata = react('r1', 'w1', '👍');
      const old = await db.message.create({ data: { organizationId: orgId, conversationId, direction: 'INBOUND', type: 'SYSTEM', metadata } });
      expect((await chats.messageToDto(old)).label).toBe('Reacted 👍');
    });
  });

  describe('places, contact cards and buttons', () => {
    const customer = '15550002001';
    const send = (id: string, type: string, content: object) =>
      on('messages', { messages: [{ from: customer, id, timestamp: seconds(), type, [type]: content }] });
    const dto = async () => chats.messageToDto((await chat(customer)).messages[0]);

    it('show what the customer sent, and a tapped button can be searched and waits for a reply', async () => {
      await connect();
      await send('b1', 'interactive', { type: 'button_reply', button_reply: { id: '1', title: 'Book a table' } });
      expect(await dto()).toMatchObject({ type: 'TEXT', text: 'Book a table', label: null });
      const found = await chats.list(owner, { page: 1, limit: 10, q: 'a table' } as ListConversationsQueryDto);
      expect(found.data[0]).toMatchObject({ lastMessagePreview: 'Book a table', waitingSince: expect.any(Date) });
    });

    it('show a place', async () => {
      await connect();
      await send('l1', 'location', { latitude: 51.5, longitude: -0.12, name: 'Cafe', address: '1 High Street' });
      expect(await dto()).toMatchObject({ location: { latitude: 51.5, longitude: -0.12, name: 'Cafe', address: '1 High Street' } });
    });

    it('show contact cards', async () => {
      await connect();
      await on('messages', {
        messages: [{ from: customer, id: 'c1', timestamp: seconds(), type: 'contacts', contacts: [{ name: { formatted_name: 'Ann' }, phones: [{ phone: '+1 555 000 2001' }] }] }],
      });
      expect(await dto()).toMatchObject({ label: 'Contact card', contacts: [{ name: 'Ann', phones: ['+1 555 000 2001'] }] });
    });

    it('also show a button that was stored before its text was read', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      const { id: conversationId } = await chat(customer);
      const metadata = { type: 'button', button: { text: 'Yes', payload: 'Y' } };
      const old = await db.message.create({ data: { organizationId: orgId, conversationId, direction: 'INBOUND', type: 'SYSTEM', metadata } });
      expect(await chats.messageToDto(old)).toMatchObject({ text: 'Yes', label: null });
    });
  });

  describe('a number added with typed-in Meta details', () => {
    const typed = () => ({
      wabaId: waba, phoneNumberId: phoneId, displayPhone: '+15550001000', displayName: 'Shop', accessToken: `typed-${waba}`,
    });
    beforeEach(() => {
      onboard();
      meta.tokens.set(`typed-${waba}`, waba);
    });
    const stored = () => db.whatsAppNumber.findFirstOrThrow({ where: { organizationId: orgId } });

    it('is saved first, then asks Meta for its messages, and is connected once they come here', async () => {
      const dto = await numbers.connectMeta(orgId, typed());
      expect(dto.isConnected).toBe(true);
      expect((await stored()).isConnected).toBe(true);
      expect(meta.calls).toEqual([`GET /${waba}/phone_numbers`, `POST /${waba}/subscribed_apps`, `GET /${waba}/subscribed_apps`]);
    });

    it('does not count as connected when Meta refuses, until it agrees', async () => {
      meta.broken = { path: 'subscribed_apps', status: 403, code: 200 };
      const { id, isConnected } = await numbers.connectMeta(orgId, typed());
      expect([isConnected, (await stored()).isConnected]).toEqual([false, false]);
      expect(await numbers.receiveFromMeta(orgId, id)).toBe('META_REFUSED');
      meta.broken = null;
      expect(await numbers.receiveFromMeta(orgId, id)).toBeNull();
      expect((await stored()).isConnected).toBe(true);
    });

    it('stays in the list, not connected, when Meta does not answer', async () => {
      meta.broken = { path: 'subscribed_apps', status: 500 };
      const { id } = await numbers.connectMeta(orgId, typed());
      expect((await stored()).isConnected).toBe(false);
      await expect(numbers.receiveFromMeta(orgId, id)).rejects.toThrow('Meta did not answer');
    });

    it("says so when the token belongs to somebody else's Meta app, which gets the messages", async () => {
      meta.appId = '2';
      const { id, isConnected } = await numbers.connectMeta(orgId, typed());
      expect(isConnected).toBe(false);
      expect(await numbers.receiveFromMeta(orgId, id)).toBe('OTHER_APP');
    });

    it('is connected by its first event when we cannot know it earlier', async () => {
      env.META_APP_ID = '';
      const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
      const none = {} as never;
      const unsure = new WhatsAppNumbersService(
        db as never, realtime as never, new CredentialsService({ get: () => '' } as never), files as never,
        new WhatsAppService(config, new MetaCloudProvider(config), none, none),
      );
      const { id, isConnected } = await unsure.connectMeta(orgId, typed());
      expect(isConnected).toBe(false);
      expect(await unsure.receiveFromMeta(orgId, id)).toBe('UNCONFIRMED');
      await inbound('w1', '15550002001', 'Hello');
      expect((await stored()).isConnected).toBe(true);
      expect(await unsure.receiveFromMeta(orgId, id)).toBeNull();
    });

    it('is refused when the same phone is here with a QR code, before Meta is asked for anything more', async () => {
      const qr = { organizationId: orgId, provider: 'UNOFFICIAL' as const, displayName: 'Shop phone', displayPhone: '+1 555 000 1000', phoneNumberId: `s${++serial}`, accessToken: 't' };
      const { id } = await db.whatsAppNumber.create({ data: qr });
      await expect(numbers.connectMeta(orgId, typed())).rejects.toThrow('This phone is already in your numbers as “Shop phone”. Nothing was added.');
      await db.whatsAppNumber.update({ where: { id }, data: { isConnected: false } });
      await expect(numbers.connectMeta(orgId, typed())).rejects.toThrow('Choose Reconnect there to link it again.');
      expect(meta.calls).toEqual([`GET /${waba}/phone_numbers`, `GET /${waba}/phone_numbers`]);
      expect(await db.whatsAppNumber.count({ where: { organizationId: orgId } })).toBe(1);
      // Another workspace only typed that phone in, which proves nothing.
      expect((await numbers.connectMeta(await organization(), typed())).isConnected).toBe(true);
    });

    describe('whose number is deleted', () => {
      const subscribed = () => meta.accounts.get(waba)!.subscribed;
      const log = () => warn.mock.calls.map((c) => String(c[0]));
      let warn: jest.SpyInstance;
      beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn')));
      afterEach(() => warn.mockRestore());
      const second = async (organizationId = orgId) => {
        const other = { id: `9${++serial}`, display_phone_number: '+1 555-000-3000' };
        onboard(other);
        return numbers.connectMeta(organizationId, { ...typed(), phoneNumberId: other.id, displayPhone: other.display_phone_number });
      };

      it('no longer gets messages from Meta', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        expect(subscribed()).toBe(true);
        await deleteNumber(id);
        expect(subscribed()).toBe(false);
        expect(await db.whatsAppNumber.count({ where: { id } })).toBe(0);
      });

      it.each(['this', 'another'])('stays subscribed while a number of %s workspace is in the same account', async (whose) => {
        const { id } = await numbers.connectMeta(orgId, typed());
        const [organizationId, by] = whose === 'this' ? [orgId, owner] : await (async () => {
          const other = await organization();
          return [other, await person(other, Role.OWNER)] as const;
        })();
        const left = await second(organizationId);
        // Also while the other one is not connected right now.
        await db.whatsAppNumber.update({ where: { id: left.id }, data: { isConnected: false, metaLink: 'UNCONFIRMED' } });
        await deleteNumber(id);
        expect(subscribed()).toBe(true);
        expect(meta.calls).not.toContain(`DELETE /${waba}/subscribed_apps`);
        await deleteNumber(left.id, by);
        expect(subscribed()).toBe(false);
      });

      it('and the last other one at the same moment, still ends it', async () => {
        const [first, other] = [await numbers.connectMeta(orgId, typed()), await second()];
        await Promise.all([deleteNumber(first.id), deleteNumber(other.id)]);
        expect(subscribed()).toBe(false);
      });

      it.each(['GET /debug_token', 'DELETE'])('while another one is added (at %s), keeps the messages of that one', async (call) => {
        const { id } = await numbers.connectMeta(orgId, typed());
        let added: Promise<{ id: string; isConnected: boolean }> | undefined;
        during(call === 'DELETE' ? `DELETE /${waba}/subscribed_apps` : call, () => (added = second()));
        await deleteNumber(id);
        expect(meta.calls).toContain(`DELETE /${waba}/subscribed_apps`);
        const { isConnected, metaLink } = await row((await added!).id);
        expect([isConnected, metaLink, subscribed()]).toEqual([true, 'RECEIVING', true]);
      });

      it('while another one is added and deleted again, ends them after all', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        during(`DELETE /${waba}/subscribed_apps`, async () => {
          const { id: added } = await second();
          during(`POST /${waba}/subscribed_apps`, () => db.whatsAppNumber.delete({ where: { id: added } }));
        });
        await deleteNumber(id);
        expect(subscribed()).toBe(false);
      });

      it('and the messages of a new one cannot be started again, that one says it is not connected', async () => {
        const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
        const { id } = await numbers.connectMeta(orgId, typed());
        let added = '';
        during(`DELETE /${waba}/subscribed_apps`, async () => {
          added = (await second()).id;
          during(`POST /${waba}/subscribed_apps`, async () => void (meta.broken = { path: 'subscribed_apps', status: 500 }));
        });
        await deleteNumber(id);
        expect(await row(added)).toMatchObject({ isConnected: false, metaLink: 'NOT_SUBSCRIBED' });
        expect(error.mock.calls.flat().join()).toContain('could not be started again');
        expect(log().join()).not.toContain('not stopped at Meta');
        error.mockRestore();
      });

      it.each(['POST', 'GET'])('while Meta is asked again for its messages (%s), ends them all the same', async (method) => {
        const { id } = await numbers.connectMeta(orgId, typed());
        during(`${method} /${waba}/subscribed_apps`, () => deleteNumber(id));
        await expect(controller().reconnect(owner, id, {})).rejects.toThrow(NotFoundException);
        expect(subscribed()).toBe(false);
      });

      it('while Meta is asked again and then stops answering, ends them all the same', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        during(`GET /${waba}/subscribed_apps`, async () => {
          await deleteNumber(id);
          meta.accounts.get(waba)!.subscribed = true; // the request before this one came later
          meta.cutOff = 'subscribed_apps';
          setTimeout(() => (meta.cutOff = null), 0);
        });
        await expect(controller().reconnect(owner, id, {})).rejects.toThrow(NotFoundException);
        expect(subscribed()).toBe(false);
      });

      it('while it is being added, ends them all the same', async () => {
        during(`POST /${waba}/subscribed_apps`, async () => deleteNumber((await stored()).id));
        await expect(controller().create(owner, typed())).rejects.toThrow(NotFoundException);
        expect(subscribed()).toBe(false);
      });

      it('and its token was replaced while Meta was asked, says nothing about a deletion', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        meta.tokens.set(`newer-${waba}`, waba);
        during(`GET /${waba}/subscribed_apps`, () => numbers.update(orgId, id, { accessToken: `newer-${waba}` }));
        await expect(controller().reconnect(owner, id, {})).resolves.toMatchObject({ connected: true });
        expect(subscribed()).toBe(true);
      });

      it('with all others of the account asks Meta only once when it does not answer', async () => {
        await numbers.connectMeta(orgId, typed());
        await second();
        const third = { id: `9${++serial}`, display_phone_number: '+1 555-000-5000' };
        onboard(third);
        await numbers.connectMeta(orgId, { ...typed(), phoneNumberId: third.id, displayPhone: third.display_phone_number });
        meta.calls = [];
        meta.broken = { path: 'subscribed_apps', status: 503 };
        await orgs.delete(owner, 'password', '127.0.0.1');
        expect(meta.calls).toEqual([`GET /${waba}/subscribed_apps`]);
        expect(log().join('\n')).toContain(`Events of account ${waba} not stopped`);
      });

      it("never ends the subscription of another Meta app, also when ours is there too", async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        meta.appId = '2'; // the saved token was made for somebody else's app
        await deleteNumber(id);
        expect(subscribed()).toBe(true);

        phoneId = `9${++serial}`;
        onboard({ id: phoneId, display_phone_number: '+1 555-000-1000' });
        meta.accounts.get(waba)!.otherApps = ['1'];
        const again = await numbers.connectMeta(orgId, typed());
        await deleteNumber(again.id);
        expect(subscribed()).toBe(true);
        expect(meta.calls).not.toContain(`DELETE /${waba}/subscribed_apps`);
        expect(log().join()).toContain('debug_token refused');
      });

      it.each([[403, 200], [500, 1], [401, 190]])('is deleted all the same when Meta answers %d', async (status, code) => {
        const { id } = await numbers.connectMeta(orgId, typed());
        meta.broken = { path: 'subscribed_apps', status, code };
        await deleteNumber(id);
        expect(await db.whatsAppNumber.count({ where: { id } })).toBe(0);
        expect(log().join('\n')).toMatch(new RegExp(`Events of account ${waba} not stopped`));
        expect(log().join('\n')).not.toContain(typed().accessToken);
      });

      it('with the whole workspace ends it for every account, and only there', async () => {
        await numbers.connectMeta(orgId, typed());
        await second();
        const mine = waba;
        waba = `7${++serial}`;
        phoneId = `9${++serial}`;
        onboard({ id: phoneId, display_phone_number: '+1 555-000-4000' });
        meta.tokens.set(`typed-${waba}`, waba);
        await numbers.connectMeta(await organization(), { ...typed(), accessToken: `typed-${waba}` });
        await orgs.delete(owner, 'password', '127.0.0.1');
        expect(meta.accounts.get(mine)!.subscribed).toBe(false);
        expect(subscribed()).toBe(true);
        expect(await db.whatsAppNumber.count({ where: { organizationId: orgId } })).toBe(0);
        expect(meta.calls.filter((c) => c === `DELETE /${mine}/subscribed_apps`)).toHaveLength(1);
      });

      it('with a workspace that also has a number next to the phone app in that account', async () => {
        await connect();
        await second();
        meta.tokens.delete(typed().accessToken); // the access of the other number still works
        await orgs.delete(owner, 'password', '127.0.0.1');
        expect(subscribed()).toBe(false);
      });

      it('and Meta does not answer, does not keep the whole workspace', async () => {
        await numbers.connectMeta(orgId, typed());
        meta.broken = { path: 'subscribed_apps', status: 503 };
        await orgs.delete(owner, 'password', '127.0.0.1');
        expect(await db.organization.count({ where: { id: orgId } })).toBe(0);
        expect(log().join('\n')).not.toContain(typed().accessToken);
      });
    });

    describe('whose access token runs out', () => {
      const customer = '15550002001';
      const send = async () => messages.send(owner, (await chat(customer)).id, { text: 'Hi' });
      const link = async () => {
        const { isConnected, metaLink } = await stored();
        return [isConnected, metaLink];
      };

      it('is not connected until there is a new one, and keeps its chats', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        await inbound('w1', customer, 'Hello');
        meta.broken = { path: '/messages', status: 401, code: 190 };
        expect(await send()).toMatchObject({ status: 'FAILED', canRetry: true, errorMessage: expect.stringContaining('no longer accepts the access token') });
        expect(await link()).toEqual([false, 'TOKEN_REFUSED']);
        expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(orgId, id);
        // Customers still get through. That says nothing about the token.
        await inbound('w2', customer, 'Anybody?');
        expect(await link()).toEqual([false, 'TOKEN_REFUSED']);
        await expect(send()).rejects.toThrow('is not connected');

        meta.broken = { path: 'subscribed_apps', status: 401, code: 190 };
        expect(await numbers.receiveFromMeta(orgId, id)).toBe('TOKEN_REFUSED');
        meta.broken = null;
        meta.tokens.set('fresh', waba);
        await numbers.update(orgId, id, { accessToken: 'fresh' });
        expect(await numbers.receiveFromMeta(orgId, id)).toBeNull();
        expect(await link()).toEqual([true, 'RECEIVING']);
        expect(await send()).toMatchObject({ status: 'SENT' });
        expect((await texts(customer)).slice(0, 3)).toEqual(['Hello', 'Hi', 'Anybody?']);
      });

      it.each([[429, 4], [400, 80007], [500, 190], [403, 10], [400, 100], [400, 131047]])(
        'stays connected after any other answer (%d, code %d)', async (status, code) => {
          await numbers.connectMeta(orgId, typed());
          await inbound('w1', customer, 'Hello');
          meta.broken = { path: '/messages', status, code };
          expect(await send()).toMatchObject({ status: 'FAILED' });
          expect(await link()).toEqual([true, 'RECEIVING']);
        });

      it('is not judged by a late answer about the old token', async () => {
        const { id } = await numbers.connectMeta(orgId, typed());
        const before = await stored();
        meta.tokens.set('fresh', waba);
        await numbers.update(orgId, id, { accessToken: 'fresh' });
        await numbers.receiveFromMeta(orgId, id);
        await numbers.tokenRefused(before);
        expect(await link()).toEqual([true, 'RECEIVING']);
      });

      it('is left alone when it is not a number of Meta', async () => {
        const { id } = await numbers.create(orgId, {
          provider: 'THREESIXTYDIALOG', phoneNumberId: phoneId, displayPhone: `+${SHOP}`, displayName: 'D', accessToken: 't',
        });
        expect(await numbers.tokenRefused(await row(id))).toBe(false);
        expect(await row(id)).toMatchObject({ isConnected: true, metaLink: null });
      });
    });

    describe('before we kept whether its messages come here', () => {
      const old = async (subscribed: boolean) => {
        meta.accounts.get(waba)!.subscribed = subscribed;
        const { id } = await db.whatsAppNumber.create({ data: { ...typed(), organizationId: orgId } });
        return id;
      };
      const check = () => new MetaLinkCheckService(db as never, numbers).run(0);
      const state = async (id: string) => {
        const { isConnected, metaLink } = await row(id);
        return [isConnected, metaLink];
      };

      it('is looked at once, and says so when nothing comes', async () => {
        const id = await old(false);
        expect(await check()).toBe(true);
        expect(await state(id)).toEqual([false, 'NOT_SUBSCRIBED']);
        expect(meta.calls).toEqual([`GET /${waba}/subscribed_apps`]); // only looks
        await check();
        expect(meta.calls).toHaveLength(1);
        expect(await numbers.receiveFromMeta(orgId, id)).toBeNull(); // Reconnect
        expect(await state(id)).toEqual([true, 'RECEIVING']);
      });

      it('stays connected when its messages come, or when nobody can say', async () => {
        const id = await old(true);
        meta.broken = { path: 'subscribed_apps', status: 403, code: 10 };
        expect(await check()).toBe(true);
        expect(await state(id)).toEqual([true, null]);
        meta.broken = null;
        await Promise.all([check(), check()]); // two servers
        expect(await state(id)).toEqual([true, 'RECEIVING']);
      });

      it('waits for another time as soon as Meta limits us', async () => {
        const id = await old(false);
        await db.whatsAppNumber.create({ data: { ...typed(), phoneNumberId: `9${++serial}`, organizationId: orgId } });
        meta.broken = { path: 'subscribed_apps', status: 400, code: 80007 };
        expect(await check()).toBe(false);
        expect(meta.calls).toHaveLength(1);
        expect(await state(id)).toEqual([true, null]);
        meta.broken = { path: 'subscribed_apps', status: 401, code: 190 };
        expect(await check()).toBe(true);
        expect(await state(id)).toEqual([false, 'TOKEN_REFUSED']);
      });

      it('does not wait for an account that never answers, and looks at that one again later', async () => {
        const id = await old(false);
        const failing = waba;
        waba = `7${++serial}`;
        phoneId = `9${++serial}`;
        onboard();
        meta.tokens.set(`typed-${waba}`, waba);
        const next = await old(false);
        meta.broken = { path: `${failing}/subscribed_apps`, status: 500 };
        expect(await check()).toBe(false);
        expect([await state(id), await state(next)]).toEqual([[true, null], [false, 'NOT_SUBSCRIBED']]);
        meta.broken = null;
        meta.calls = [];
        expect(await check()).toBe(true);
        expect(meta.calls).toEqual([`GET /${failing}/subscribed_apps`]);
        expect(await state(id)).toEqual([false, 'NOT_SUBSCRIBED']);
      });

      it('needs no question to Meta once a message came', async () => {
        const id = await old(true);
        await inbound('w1', '15550002001', 'Hello');
        expect(await state(id)).toEqual([true, 'RECEIVING']);
        await check();
        expect(meta.calls).toEqual([]);
      });

      it('leaves the other kinds of numbers alone', async () => {
        await connect();
        meta.calls = [];
        await check();
        expect(meta.calls).toEqual([]);
      });
    });

    it('gets in only once when somebody adds the same phone with a QR code at the same moment', async () => {
      const gone: string[] = [];
      const gateway = jest.spyOn(UnofficialOnboardingService.prototype as never, 'logoutSession' as never)
        .mockImplementation((async (id: string) => void gone.push(id)) as never);
      const session = jest.spyOn(UnofficialOnboardingService.prototype as never, 'createSession' as never)
        .mockImplementation((async () => `s${++serial}`) as never);
      const config = { get: (key: string) => (key === 'UNOFFICIAL_ENABLED' ? true : 'x') } as never;
      const qr = new UnofficialOnboardingService(config, numbers, {} as never);
      for (let i = 0; i < 15; i++) {
        await db.whatsAppNumber.deleteMany();
        gone.length = 0;
        const results = await Promise.allSettled([
          numbers.connectMeta(orgId, typed()),
          qr.connect({ organizationId: orgId, riskAcceptedById: owner.userId, displayName: 'Phone', displayPhone: '+15550001000' }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        const [added] = await db.whatsAppNumber.findMany();
        expect(await db.whatsAppNumber.count()).toBe(1);
        if (added.provider === 'UNOFFICIAL') expect(gone).toEqual([]);
      }
      gateway.mockRestore();
      session.mockRestore();
    });

    it("cannot be asked for by another workspace, or for a number that is connected in another way", async () => {
      const { id } = await numbers.connectMeta(orgId, typed());
      await expect(numbers.receiveFromMeta(await organization(), id)).rejects.toThrow('not found');
      await db.whatsAppNumber.update({ where: { id }, data: { onPhoneApp: true } });
      await expect(numbers.receiveFromMeta(orgId, id)).rejects.toThrow('another way');
    });
  });

  const redisPort = Number(process.env.TEST_REDIS_PORT);
  (redisPort ? describe : describe.skip)('live messages in the real queue', () => {
    const connection = { host: '127.0.0.1', port: redisPort };
    const customer = '15550002001';
    const until = async (check: () => Promise<boolean>, ms: number): Promise<number> => {
      const started = Date.now();
      while (!(await check())) {
        if (Date.now() - started > ms) throw new Error(`did not happen in ${ms} ms`);
        await sleep(20);
      }
      return Date.now() - started;
    };

    const withQueue = async (run: (inbox: WebhookInboxService) => Promise<void>): Promise<void> => {
      const name = `live-${++serial}`;
      // As in queues.module.ts.
      const queue = new Queue<WebhookJobData>(name, {
        connection,
        defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 2000 } },
      });
      const other = new Queue<WebhookJobData>(`${name}-other`, { connection });
      const inbox = new WebhookInboxService(db as never, queue as never, other as never, other as never, config);
      const processor = liveWith(inbox);
      const worker = new Worker<WebhookJobData>(name, (job) => processor.process(job), { connection });
      try {
        await db.webhookEvent.deleteMany();
        await run(inbox);
      } finally {
        await worker.close();
        for (const q of [queue, other]) {
          await q.obliterate({ force: true });
          await q.close();
        }
      }
    };
    const stored = async () =>
      (await db.message.findMany({ where: { organizationId: orgId }, orderBy: { updatedAt: 'asc' } })).map((m) => m.waMessageId);

    it('for a number we know are handled at once, in order and once, while the rest of the event waits for its number', async () => {
      env.COEXISTENCE_ENABLED = false;
      await withQueue(async (inbox) => {
        const add = (phoneNumberId: string) =>
          numbers.create(orgId, { phoneNumberId, wabaId: waba, displayPhone: `+1555${++serial}`, displayName: 'N', accessToken: 't' });
        await add('known');
        const change = (phone_number_id: string, id: string, body: string) => ({
          field: 'messages', value: { metadata: { phone_number_id }, messages: [text(id, customer, body)] },
        });
        const send = (...changes: object[]) =>
          inbox.accept({
            kind: 'meta', source: 'META', receivedAt: '',
            payload: { object: 'whatsapp_business_account', entry: [{ id: waba, changes }] },
          } as WebhookEventData);
        await send(change('unknown', 'u1', 'for later'), change('known', 'w1', 'first'));
        await send(change('known', 'w2', 'second'));
        expect(await until(async () => (await stored()).length === 2, 40_000)).toBeLessThan(1500);
        expect(await stored()).toEqual(['w1', 'w2']);

        await until(async () => (await db.webhookEvent.count()) === 1, 1000);
        const [left] = await db.webhookEvent.findMany();
        expect(JSON.stringify(left.data)).toContain('for later');
        expect(JSON.stringify(left.data)).not.toContain('first');

        await add('unknown');
        await until(async () => (await stored()).length === 3, 10_000);
        await until(async () => (await db.webhookEvent.count()) === 0, 1000);
        const announced = realtime.emitMessageCreated.mock.calls.map(([, , { message }]) => message.text);
        expect(announced).toEqual(['first', 'second', 'for later']);
      });
    }, 60_000);

    it.each([[false], [true]])('do not wait for one without a phone number (setting on: %s)', async (isOn) => {
      if (isOn) await connect();
      else {
        await numbers.create(orgId, { phoneNumberId: phoneId, wabaId: waba, displayPhone: `+${SHOP}`, displayName: 'N', accessToken: 't' });
      }
      env.COEXISTENCE_ENABLED = isOn;
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await withQueue(async (inbox) => {
        await inbox.accept({
          kind: 'meta', source: 'META', receivedAt: new Date().toISOString(),
          payload: event('messages', {
            metadata: metadata(),
            contacts: [hiddenPerson, { wa_id: customer, user_id: 'US.2', profile: { name: 'Mia' } }],
            messages: [text('w1', customer, 'first'), hiddenText('h1', 'private words'), text('w2', customer, 'second')],
          }),
        } as WebhookEventData);
        expect(await until(async () => (await stored()).length === 2, 40_000)).toBeLessThan(1500);
        // The event is done, so nothing is tried again.
        await until(async () => (await db.webhookEvent.count()) === 0, 1000);
        expect(await stored()).toEqual(['w1', 'w2']);
        expect(realtime.emitMessageCreated.mock.calls.map(([, , { message }]) => message.text)).toEqual(['first', 'second']);
        expect(await db.conversation.count({ where: { organizationId: orgId } })).toBe(1);
        expect(await chat(customer)).toMatchObject({ unreadCount: 2, lastMessagePreview: 'second' });
        expect(await aside()).toEqual(['h1']);
        const logged = warn.mock.calls.map(String).filter((line) => line.includes('Set aside'));
        expect(logged).toHaveLength(1);
        expect(logged[0]).not.toMatch(/private|US\.1|someone/);
      });
      warn.mockRestore();
    }, 60_000);
  });

  describe('connecting that goes wrong halfway', () => {
    const subscribed = () => meta.accounts.get(waba)!.subscribed;
    const customer = '15550002001';

    it.each([[400, /did not let/], [503, /did not answer/]])('leaves nothing behind when Meta says %s', async (status, message) => {
      const code = onboard();
      meta.broken = { path: 'subscribed_apps', status };
      const params = { organizationId: orgId, wabaId: waba, phoneNumberId: phoneId };
      await expect(connectPhone({ ...params, code })).rejects.toThrow(message);
      expect(await db.whatsAppNumber.count()).toBe(0);
      expect(subscribed()).toBe(false);
      meta.broken = null;
      expect((await connectPhone({ ...params, code: onboard() })).isConnected).toBe(true);
    });

    it('puts a number that was here before back as it was', async () => {
      const { id } = await connect();
      await phoneApp.disconnect(orgId, id);
      const before = await row(id);
      meta.broken = { path: 'subscribed_apps', status: 400 };
      phoneId = `9${++serial}`;
      const code = onboard();
      await expect(connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: phoneId, code })).rejects.toThrow();
      expect({ ...(await row(id)), updatedAt: null }).toEqual({ ...before, updatedAt: null });
    });

    it('keeps the number, and its messages, when saving fails after Meta has started', async () => {
      const save = jest.spyOn(numbers, 'finishLink').mockRejectedValueOnce(new Error('database is down'));
      const code = onboard();
      await expect(connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: phoneId, code })).rejects.toThrow();
      save.mockRestore();
      const [{ id, isConnected, phoneApp: phone }] = await numbers.list(owner);
      expect([isConnected, phone]).toEqual([false, expect.objectContaining({ unlinkReason: null })]);
      await inbound('w1', customer, 'Hello');
      expect(await texts(customer)).toEqual(['Hello']);
      expect(await phoneApp.reconnect(orgId, id)).toBe(false); // so the page starts a new signup
      expect(await connect()).toMatchObject({ id, isConnected: true });
    });

    it('waits a moment for a number it does not know yet, but not for ever', async () => {
      const none = {} as never;
      const inbox = new WebhookInboxService(db as never, none, none, none, config);
      const worker = liveWith(inbox);
      const payload = event('messages', { metadata: metadata(), messages: [text('w1', customer, 'Hello')] });
      const attempt = async (attemptsMade: number, source = 'META') => {
        await db.webhookEvent.deleteMany();
        const data = { kind: 'meta', source, payload, receivedAt: '' };
        const { id: eventId } = await db.webhookEvent.create({ data: { data, nextTryAt: new Date() } });
        await worker.process({ data: { eventId }, attemptsMade, opts: { attempts: 5 } } as never);
        return db.webhookEvent.count();
      };
      await expect(attempt(0)).rejects.toThrow(/not known yet/);
      expect(await attempt(4)).toBe(0);
      expect(await attempt(0, 'THREESIXTYDIALOG')).toBe(0);
      await connect();
      expect(await attempt(1)).toBe(0);
      expect(await texts(customer)).toEqual(['Hello']);
    });

    it('asks for names and chats again after a disconnect in between', async () => {
      meta.broken = { path: 'smb_app_data', status: 503 };
      const { id } = await connect();
      await phoneApp.disconnect(orgId, id);
      await db.phoneImport.updateMany({ data: { nextTryAt: new Date(0) } });
      await imports.sweep();
      expect((await row(id)).phoneImport).toMatchObject({ historyState: 'WAITING', nextTryAt: null, holdUntil: null });
      meta.broken = null;
      const resumed = jest.spyOn(imports, 'resume');
      expect(await phoneApp.reconnect(orgId, id)).toBe(true);
      await resumed.mock.results[0].value;
      resumed.mockRestore();
      expect(meta.syncs).toHaveLength(2);
      const state = (await row(id)).phoneImport!;
      expect(state).toMatchObject({ contactsState: 'REQUESTED', historyState: 'REQUESTED' });
      expect(state.holdUntil!.getTime() - state.startedAt.getTime()).toBe(48 * HOUR);
    });
  });

  describe('what the import reports', () => {
    const customer = '15550002001';
    const hidden = { context: { user_id: 'BS.1' }, messages: [text('x1', '', 'hi', DAY)] };

    it('leaves out only what cannot be read, and counts it once', async () => {
      const { id } = await connect();
      const bad = [
        null, { id: 'b1' }, { ...text('b2', customer, 'x', DAY), timestamp: '1e30' },
        { ...text('b3', customer, 'x', DAY), text: { body: { not: 'text' } } }, { ...text('', customer, 'x', DAY) },
      ] as object[];
      const threads = [null as never, hidden, thread(customer, text('h1', customer, 'good', DAY), ...bad, text('h2', customer, 'also good', HOUR))];
      await chunk(40, threads);
      await chunk(40, threads);
      await chunk(100, [hidden], 2);
      expect(await texts(customer)).toEqual(['good', 'also good']);
      expect((await row(id)).phoneImport).toMatchObject({ messages: 2, skippedMessages: 7, historyState: 'DONE' });
    });

    it('stores the others when the database refuses one', async () => {
      const { id } = await connect();
      await chunk(100, [thread(customer, text('h1', customer, 'a', DAY), text('h2', customer, 'half \0 text', DAY), text('h3', customer, 'c', DAY))]);
      expect(await texts(customer)).toEqual(['a', 'c']);
      expect((await row(id)).phoneImport).toMatchObject({ messages: 2, skippedMessages: 1 });
    });

    it('counts messages that were stored before a crash', async () => {
      const { id } = await connect();
      const crash = jest.spyOn(imports, 'recordHistory').mockRejectedValueOnce(new Error('crash'));
      const piece = () => chunk(100, [thread(customer, text('h1', customer, 'a', DAY), text('h2', customer, 'b', DAY))]);
      await expect(piece()).rejects.toThrow('crash');
      await piece();
      crash.mockRestore();
      expect((await row(id)).phoneImport).toMatchObject({ messages: 2, historyState: 'DONE' });
    });
  });

  it('keeps waiting customers apart: one was answered on the phone, and then wrote again', async () => {
    const customer = '15550002001';
    await connect();
    await inbound('w1', customer, 'First question');
    await inbound('w2', customer, 'Second question');
    const at = (waMessageId: string, ago: number) =>
      db.message.updateMany({ where: { waMessageId }, data: { createdAt: new Date(Date.now() - ago) } });
    await at('w1', 9000);
    await at('w2', 5000);
    await chats.refreshWaiting((await chat(customer)).id);
    await connect();
    await chunk(100, [thread(customer, text('h1', SHOP, 'First answer', 7000))]);
    const c = await chat(customer);
    expect(c.waitingSince).toEqual(c.messages.find((m) => m.waMessageId === 'w2')!.createdAt);
  });

  it('shows a second message from the phone with the same text as one of ours', async () => {
    const customer = '15550002001';
    await connect();
    await inbound('w1', customer, 'Are you open?');
    const { id: conversationId } = await chat(customer);
    const { message } = await chats.recordOutboundPlaceholder({
      conversationId, organizationId: orgId, sentByUserId: owner.userId, text: 'Yes',
    });
    await chats.markMessageFailed(message.id, { reason: 'We could not confirm', canRetry: false });
    await echo('e1', customer, 'Yes');
    const { messages } = await chat(customer);
    expect(messages.map((m) => [m.text, m.status, m.waMessageId])).toEqual([
      ['Are you open?', 'DELIVERED', 'w1'], ['Yes', 'FAILED', null], ['Yes', 'SENT', 'e1'],
    ]);
  });

  describe('answering from here', () => {
    const customer = '15550002001';
    const state = async () => {
      const { canReply, canReplyUntil } = (await chats.list(owner, { page: 1, limit: 10 } as ListConversationsQueryDto)).data[0];
      return { canReply, canReplyUntil };
    };
    const send = async () => messages.send(owner, (await chat(customer)).id, { text: 'Hi' } as never);
    const no = { canReply: false, canReplyUntil: null };

    it('is possible only after the customer wrote to the connected number, for 24 hours', async () => {
      await connect();
      await chunk(100, [thread(customer, text('h1', customer, 'Three hours ago', 3 * HOUR))]);
      expect(await state()).toEqual(no);
      await expect(send()).rejects.toThrow(/^WhatsApp lets you .*Answer on the phone that uses this number\.$/);
      await echo('e1', customer, 'From the phone'); // our own message changes nothing
      expect(await state()).toEqual(no);
      expect(meta.calls.some((c) => c.endsWith('/messages'))).toBe(false);

      await inbound('w1', customer, 'Hello again');
      const wrote = (await chat(customer)).customerWroteAt!;
      expect(await state()).toEqual({ canReply: true, canReplyUntil: new Date(wrote.getTime() + DAY) });
      expect((await send()).status).toBe('SENT');

      await db.conversation.updateMany({ data: { customerWroteAt: new Date(Date.now() - DAY - 1000) } });
      expect(await state()).toEqual(no);
    });

    it('starts again when the number is connected again', async () => {
      await connect();
      await inbound('w1', customer, 'Hello');
      expect((await state()).canReply).toBe(true);
      await connect();
      expect(await state()).toEqual(no);
    });

    it.each(['at once', 'later'])('ends when WhatsApp refuses %s, with a reason that is true', async (when) => {
      await connect();
      await inbound('w1', customer, 'Hello');
      if (when === 'at once') meta.broken = { path: '/messages', status: 400, code: 131047 };
      const sent = await send();
      if (when === 'later') {
        const { waMessageId } = await db.message.findUniqueOrThrow({ where: { id: sent.id } });
        await on('messages', { statuses: [{ id: waMessageId, status: 'failed', timestamp: seconds(), errors: [{ code: 131047 }] }] });
      }
      const { messages: [, failed] } = await chat(customer);
      expect(failed).toMatchObject({ status: 'FAILED', canRetry: false, errorMessage: expect.stringMatching(/Answer on the phone that uses this number/) });
      expect(await state()).toEqual(no);
    });

    it('says that WhatsApp refused, not that the customer never wrote, until they write again', async () => {
      const block = async () => (await chats.list(owner, { page: 1, limit: 10 } as ListConversationsQueryDto)).data[0].replyBlock;
      await connect();
      await connect(); // so "24 hours ago" is before the connection
      await inbound('w1', customer, 'Hello');
      meta.broken = { path: '/messages', status: 400, code: 131047 };
      await send();
      meta.broken = null;
      expect(await block()).toBe('REFUSED');
      await expect(send()).rejects.toThrow(/Answer on the phone/);
      await inbound('w2', customer, 'Hello?');
      expect(await block()).toBeNull();
    });
  });

  it('gives names to chats after a crash between keeping and copying them', async () => {
    const customer = '15550002001';
    await connect();
    await inbound('w1', customer, 'Hi');
    const crash = jest.spyOn(imports as never, 'rename' as never).mockRejectedValueOnce(new Error('crash') as never);
    const names = () => on('smb_app_state_sync', { state_sync: [name(customer, 'Gym Mia'), name('15550002002', 'Nobody')] });
    await expect(names()).rejects.toThrow('crash');
    crash.mockRestore();
    expect((await chat(customer)).phoneBookName).toBeNull();
    // Even when the event is never handled again, closing the hold still copies.
    await on('history', { history: [{ errors: [{ code: 2593109 }] }] });
    expect((await chat(customer)).phoneBookName).toBe('Gym Mia');
    expect(await db.heldPhoneName.count()).toBe(0);
  });

  // ---------- the end of the link ----------

  describe('disconnecting', () => {
    const customer = '15550002001';
    const removed = (reason: string | undefined, ago = 0, eventName = 'PARTNER_REMOVED') =>
      deliver({
        object: 'whatsapp_business_account',
        entry: [{
          id: 'our-own-business',
          time: Number(seconds(ago)),
          changes: [{
            field: 'account_update',
            value: {
              event: eventName,
              waba_info: { waba_id: waba, owner_business_id: '5' },
              ...(reason ? { disconnection_info: { reason, initiated_by: 'USER' } } : {}),
            },
          }],
        }],
      });

    it('here stops new messages at once, and never deregisters the number', async () => {
      const { id } = await connect();
      await inbound('w1', customer, 'before');
      const dto = await phoneApp.disconnect(orgId, id);
      expect(dto).toMatchObject({ isConnected: false, isActive: true, phoneApp: { unlinkReason: 'HERE' } });
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
      expect(meta.calls.some((c) => c.includes('register'))).toBe(false);

      await db.whatsAppNumber.update({ where: { id }, data: { linkChangedAt: new Date(Date.now() - 5000) } });
      await inbound('w2', customer, 'after');
      await echo('e2', customer, 'after, from the phone');
      await chunk(100, [thread(customer, text('h1', customer, 'late import', DAY))]);
      expect(await texts(customer)).toEqual(['before']);

      expect(await phoneApp.reconnect(orgId, id)).toBe(true);
      expect(meta.accounts.get(waba)!.subscribed).toBe(true);
      await inbound('w3', customer, 'again');
      expect(await texts(customer)).toEqual(['before', 'again']);
    });

    it('still counts as disconnected here when Meta does not answer', async () => {
      const { id } = await connect();
      meta.broken = { path: 'subscribed_apps', status: 500 };
      expect((await phoneApp.disconnect(orgId, id)).isConnected).toBe(false);
    });

    it.each([
      ['ACCOUNT_DISCONNECTED', UnlinkReason.PHONE_APP],
      ['PRIMARY_INACTIVITY', UnlinkReason.PHONE_UNUSED],
      ['BUSINESS_DOWNGRADE', UnlinkReason.PERSONAL_APP],
      [undefined, UnlinkReason.META],
    ])('on the phone is shown with its reason (%s)', async (reason, expected) => {
      const { id } = await connect();
      await inbound('w1', customer, 'kept');
      meta.endAccess(waba);
      await removed(reason);
      expect(await row(id)).toMatchObject({ isConnected: false, unlinkReason: expected });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(orgId, id);
      expect(await texts(customer)).toEqual(['kept']);
    });

    it('and connecting again keeps the chats, starts a new import and ignores old events', async () => {
      const { id } = await connect();
      await inbound('w1', customer, 'before');
      meta.endAccess(waba);
      await removed('ACCOUNT_DISCONNECTED');
      expect(await phoneApp.reconnect(orgId, id)).toBe(false); // only a new signup helps

      phoneId = `9${++serial}`; // Meta may give the number a new id
      meta.syncs = [];
      const again = await connect();
      expect(again).toMatchObject({ id, phoneNumberId: phoneId, isConnected: true, phoneApp: { unlinkReason: null } });
      expect(meta.syncs).toHaveLength(2);
      await removed('ACCOUNT_DISCONNECTED', HOUR); // sent again, late
      expect((await row(id)).isConnected).toBe(true);
      await inbound('w2', customer, 'after');
      expect(await texts(customer)).toEqual(['before', 'after']);
      expect(await db.whatsAppNumber.count({ where: { organizationId: orgId } })).toBe(1);
    });

    it('one of two numbers in an account leaves the other alone', async () => {
      const first = await connect();
      const firstPhone = phoneId;
      const second = await connectPhone({
        organizationId: orgId, wabaId: waba, phoneNumberId: '555777',
        code: onboard({ id: '555777', display_phone_number: '+1 555-000-3000' }),
      });
      await phoneApp.disconnect(orgId, first.id);
      expect(meta.accounts.get(waba)!.subscribed).toBe(true); // the other one needs the events
      expect(await phoneApp.reconnect(orgId, first.id)).toBe(true);

      // Meta's event names only the account, so Meta is asked which number it was.
      meta.accounts.get(waba)!.phones.find((p) => p.id === firstPhone)!.is_on_biz_app = false;
      await removed('ACCOUNT_DISCONNECTED');
      expect((await row(first.id)).isConnected).toBe(false);
      expect((await row(second.id)).isConnected).toBe(true);
    });

    it('one of two numbers while the other one is connected leaves the messages of that one', async () => {
      const { id } = await connect();
      const other = { id: `9${++serial}`, display_phone_number: '+1 555-000-3000' };
      const code = onboard(other);
      during(`DELETE /${waba}/subscribed_apps`, () => connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: other.id, code }));
      await phoneApp.disconnect(orgId, id);
      expect(meta.accounts.get(waba)!.subscribed).toBe(true);
    });

    it('and connecting again before Meta has answered keeps the messages', async () => {
      const { id } = await connect();
      during(`DELETE /${waba}/subscribed_apps`, () => phoneApp.reconnect(orgId, id));
      await phoneApp.disconnect(orgId, id);
      expect([(await row(id)).isConnected, meta.accounts.get(waba)!.subscribed]).toEqual([true, true]);
    });

    it('one of two numbers says so when the messages of the other one cannot be started again', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const { id } = await connect();
      const other = { id: `9${++serial}`, display_phone_number: '+1 555-000-3000' };
      const code = onboard(other);
      let added = '';
      during(`DELETE /${waba}/subscribed_apps`, async () => {
        added = (await connectPhone({ organizationId: orgId, wabaId: waba, phoneNumberId: other.id, code })).id;
        during(`POST /${waba}/subscribed_apps`, async () => void (meta.broken = { path: 'subscribed_apps', status: 500 }));
      });
      await phoneApp.disconnect(orgId, id);
      expect(await row(added)).toMatchObject({ isConnected: false, unlinkReason: 'META' });
      error.mockRestore();
    });

    it('a phone that is set up again comes back by itself only when the access still works', async () => {
      const { id } = await connect();
      const account = (eventName: string) => deliver(event('account_update', { event: eventName }));
      const phone = meta.accounts.get(waba)!.phones[0];
      phone.platform_type = 'NOT_APPLICABLE';
      await account('ACCOUNT_OFFBOARDED');
      expect(await row(id)).toMatchObject({ isConnected: false, unlinkReason: 'REREGISTERED' });
      await account('ACCOUNT_RECONNECTED');
      expect((await row(id)).isConnected).toBe(false);
      phone.platform_type = 'CLOUD_API';
      await account('ACCOUNT_RECONNECTED');
      expect(await row(id)).toMatchObject({ isConnected: true, unlinkReason: null });
    });

    it('is not decided by another provider or about another app', async () => {
      const { id } = await connect();
      const value = { event: 'PARTNER_APP_UNINSTALLED', waba_info: { waba_id: waba, partner_app_id: '999' } };
      await deliver(event('account_update', value));
      await deliver(event('account_update', { event: 'ACCOUNT_DELETED' }), 'THREESIXTYDIALOG');
      expect((await row(id)).isConnected).toBe(true);
    });

    it('removing the number also stops its events', async () => {
      const { id } = await connect();
      await phoneApp.stopBeforeDelete(orgId, id);
      await numbers.remove(orgId, id);
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
      expect(await db.heldPhoneName.count()).toBe(0);
    });

    it("cannot be done to another workspace's number", async () => {
      const { id } = await connect();
      const other = await organization();
      await expect(phoneApp.disconnect(other, id)).rejects.toThrow(/not found/);
      await expect(phoneApp.reconnect(other, id)).rejects.toThrow(/not found/);
      expect((await row(id)).isConnected).toBe(true);
    });
  });

  // ---------- numbers that stop working ----------

  describe('a number that stops working', () => {
    const [ann, ben, cid, dora] = ['15550002001', '15550002002', '15550002003', '15550002004'];
    const listed = async (viewer = owner) => outages.addTo(viewer, await numbers.list(viewer));
    const outage = async (viewer?: AuthenticatedUser) => (await listed(viewer))[0].outage;
    const gap = async (viewer?: AuthenticatedUser) => (await listed(viewer))[0].gap;
    const assign = (id: string, who = agent) =>
      db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: id, userId: who.userId } });
    const wroteAgo = (id: string, from: string, body: string, ago: number) =>
      on('messages', { messages: [text(id, from, body, ago)] });
    const removed = (reason: string | null = 'ACCOUNT_DISCONNECTED') => {
      meta.endAccess(waba);
      const disconnection_info = reason ? { reason, initiated_by: 'USER' } : undefined;
      const value = { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba }, disconnection_info };
      return deliver({ object: 'whatsapp_business_account', entry: [{ id: 'b', time: Number(seconds()), changes: [{ field: 'account_update', value }] }] });
    };
    /** As if it had stopped a while ago. */
    const since = (ago: number, lastMessageAgo?: number) =>
      db.numberOutage.updateMany({
        where: { endedAt: null },
        data: {
          startedAt: new Date(Date.now() - ago),
          ...(lastMessageAgo === undefined ? {} : { lastMessageAt: new Date(Date.now() - lastMessageAgo) }),
        },
      });
    const ask = (id: string) => db.numberOutage.findMany({ where: { whatsappNumberId: id }, orderBy: { startedAt: 'asc' } });

    it.each([
      ['ACCOUNT_DISCONNECTED', 'PHONE_APP'],
      ['PRIMARY_INACTIVITY', 'PHONE_UNUSED'],
      ['BUSINESS_DOWNGRADE', 'PERSONAL_APP'],
      ['CHANGE_NUMBER', 'NUMBER_CHANGED'],
      [null, 'META'],
    ])('says since when and why (%s)', async (reason, cause) => {
      const { id } = await connect();
      await inbound('w1', ann, 'the last one');
      const { lastInboundAt } = await row(id);
      expect(lastInboundAt).toEqual((await chat(ann)).messages[0].createdAt);
      expect(await outage()).toBeNull();
      await removed(reason);
      const { linkChangedAt } = await row(id);
      expect(await outage()).toMatchObject({ cause, since: linkChangedAt, canAsk: true, isHidden: false });
      expect(await ask(id)).toMatchObject([{ lastMessageAt: lastInboundAt, endedAt: null }]);
      // Told twice: still one, and since the first time.
      await removed(reason);
      expect(await ask(id)).toHaveLength(1);
    });

    it('is not one that was disconnected here, turned off, deleted or never got connected', async () => {
      const { id } = await connect();
      await phoneApp.disconnect(orgId, id);
      expect([await outage(), await gap()]).toEqual([null, null]);
      await connect();
      await removed();
      expect(await outage()).not.toBeNull();
      await numbers.update(orgId, id, { isActive: false });
      expect(await outage()).toBeNull();
      await numbers.update(orgId, id, { isActive: true });
      expect(await outage()).not.toBeNull();
      // Giving it up here ends it.
      await phoneApp.disconnect(orgId, id);
      expect(await db.numberOutage.count()).toBe(0);

      waba = `7${++serial}`;
      phoneId = `9${++serial}`;
      meta.broken = { path: 'subscribed_apps', status: 400 };
      await expect(
        connectPhone({ organizationId: orgId, code: onboard({ id: phoneId, display_phone_number: '+1 555-000-3000' }), wabaId: waba, phoneNumberId: phoneId }),
      ).rejects.toThrow();
      expect(await db.numberOutage.count()).toBe(0);
    });

    it('is shown to those who work with it, and to no other workspace', async () => {
      const { id } = await connect();
      await removed();
      expect(await listed(agent)).toEqual([]);
      const { id: outageId } = (await outage())!;
      await expect(outages.ask(agent, id)).rejects.toThrow(/not found/);
      await expect(outages.hide(agent, id, outageId, 'PHONE_APP')).rejects.toThrow(/not found/);

      const other = await person(await organization(), Role.OWNER);
      expect(await listed(other)).toEqual([]);
      await expect(outages.ask(other, id)).rejects.toThrow(/not found/);
      await expect(outages.hide(other, id, outageId, 'PHONE_APP')).rejects.toThrow(/not found/);
      await expect(outages.setChecker(other.organizationId, id, outageId, other.userId)).rejects.toThrow();
      await expect(outages.setChecked(other.organizationId, id, outageId, other.userId)).rejects.toThrow();
      expect(realtime.emitNumberAsked).not.toHaveBeenCalled();

      await assign(id);
      expect((await outage(agent))!.cause).toBe('PHONE_APP');
    });

    it('hides its notice for one person and one event only', async () => {
      const { id } = await connect();
      await assign(id);
      await removed();
      const { id: outageId } = (await outage())!;
      await outages.hide(owner, id, outageId, 'PHONE_APP');
      await outages.hide(owner, id, outageId, 'PHONE_APP');
      expect([(await outage())!.isHidden, (await outage(agent))!.isHidden]).toEqual([true, false]);

      // Somebody needs help: whoever can help sees it again, until they close it again.
      await outages.ask(agent, id);
      expect((await outage())!.isHidden).toBe(false);
      await outages.hide(owner, id, outageId, 'PHONE_APP');
      expect((await outage())!.isHidden).toBe(true);

      await connect();
      await removed();
      expect((await outage())!.isHidden).toBe(false);
    });

    it('lets people ask the owners and admins, once an hour', async () => {
      const { id } = await connect();
      await assign(id);
      const admin = await person(orgId, Role.ADMIN);
      await removed();
      await outages.ask(agent, id);
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(1);
      const [org, asked, what] = realtime.emitNumberAsked.mock.calls[0];
      expect([org, [...asked].sort(), what]).toEqual([
        orgId, [owner.userId, admin.userId].sort(), { numberId: id, askedByName: 'Person AGENT' },
      ]);
      expect(await outage(owner)).toMatchObject({ askedById: agent.userId, askedByName: 'Person AGENT', canAsk: false });
      await outages.ask(agent, id);
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(1);
      await db.numberOutage.updateMany({ data: { askedAt: new Date(Date.now() - HOUR) } });
      expect((await outage(agent))!.canAsk).toBe(true);
      await outages.ask(agent, id);
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(2);
      await connect();
      await expect(outages.ask(agent, id)).rejects.toThrow(/works again/);
    });

    it('lets people ask once an hour, also when it comes back and stops again', async () => {
      const { id } = await connect();
      await assign(id);
      for (let i = 0; i < 3; i++) {
        await removed();
        await outages.ask(agent, id);
        expect(await outage(agent)).toMatchObject({ canAsk: false, askedByName: 'Person AGENT' });
        await connect();
      }
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(1);
      await removed();
      await numbers.update(orgId, id, { isActive: false });
      await expect(outages.ask(agent, id)).rejects.toThrow();
    });

    it('stays connected when somebody finished connecting while Meta was asked about the loss', async () => {
      const { id } = await connect();
      // The access still works for the new connection, but Meta answers about the old one.
      let isConnecting = false;
      meta.onRequest = async (call) => {
        if (call !== `GET /${phoneId}` || isConnecting) return;
        isConnecting = true;
        meta.onRequest = null;
        await connect();
        meta.broken = { path: `/${phoneId}`, status: 400, code: 100 };
      };
      const disconnection_info = { reason: 'ACCOUNT_DISCONNECTED' };
      await deliver(event('account_update', { event: 'PARTNER_REMOVED', waba_info: { waba_id: waba }, disconnection_info }));
      meta.broken = null;
      expect(isConnecting).toBe(true);
      expect(await row(id)).toMatchObject({ isConnected: true, unlinkReason: null });
      expect(await db.numberOutage.count()).toBe(0);
    });

    it('counts from the new loss when the previous version of the app connected it in between', async () => {
      const { id } = await connect();
      await removed();
      await since(5 * DAY, 5 * DAY);
      await db.whatsAppNumber.update({ where: { id }, data: { isConnected: true, unlinkReason: null, linkChangedAt: null } });
      expect(await outage()).toBeNull();
      await removed('PRIMARY_INACTIVITY');
      const now = (await outage())!;
      expect(now.cause).toBe('PHONE_UNUSED');
      expect(Date.now() - now.since.getTime()).toBeLessThan(HOUR);
      expect(await db.numberOutage.count()).toBe(1);
    });

    it('remembers the newest message of a customer, not one that comes late', async () => {
      const { id } = await connect();
      await wroteAgo('w1', ann, 'new', 1000);
      const { lastInboundAt } = await row(id);
      await wroteAgo('w2', ben, 'late', HOUR);
      expect((await row(id)).lastInboundAt).toEqual(lastInboundAt);
      await on('messages', { messages: [{ ...text('w3', ben, 'wrong clock'), timestamp: seconds(-2 * DAY) }] });
      expect((await row(id)).lastInboundAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    describe('and is connected again', () => {
      /** Out for two hours, the last message before that came three hours ago. */
      const outAndBack = async () => {
        const { id } = await connect();
        await removed();
        await since(2 * HOUR, 3 * HOUR);
        await connect();
        return id;
      };
      const status = async (waId: string) => {
        const { status: state, unreadCount, waitingSince } = await chat(waId);
        return { state, unreadCount, isWaiting: !!waitingSince };
      };

      it('shows customers who wrote meanwhile as new, unless they got an answer on the phone', async () => {
        await connect();
        await chunk(100, [thread(cid, text('c0', cid, 'thanks, bye', 2 * DAY))]);
        await chats.updateStatus(owner, (await chat(cid)).id, 'RESOLVED');
        await inbound('d0', dora, 'nobody answered this');
        await db.message.updateMany({ where: { waMessageId: 'd0' }, data: { createdAt: new Date(Date.now() - 5 * HOUR) } });
        await db.conversation.updateMany({ where: { contact: { waId: dora } }, data: { waitingSince: new Date(Date.now() - 5 * HOUR) } });
        await chats.refreshWaiting((await chat(dora)).id);
        await removed();
        await since(2 * HOUR, 3 * HOUR);
        await connect();
        expect(await gap()).toMatchObject({ result: 'FETCHING', wrote: 0, checkerId: owner.userId });

        await chunk(50, [
          thread(ann, text('a1', ann, 'old question', DAY), text('a2', ann, 'Are you open?', HOUR), text('a3', ann, 'Hello?', HOUR / 2)),
          thread(ben, text('b1', ben, 'Is it ready?', HOUR), text('b2', SHOP, 'Yes!', HOUR / 2)),
        ]);
        await chunk(100, [
          thread(cid, text('c1', cid, 'One more thing', HOUR)),
          thread('15550002005', text('e1', '15550002005', 'long before', 4 * HOUR)),
        ], 2);
        expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 2, isWaiting: true });
        expect((await chat(ann)).waitingSince).toEqual((await chat(ann)).messages[1].createdAt);
        expect(await status(ben)).toEqual({ state: 'OPEN', unreadCount: 0, isWaiting: false });
        expect(await status(cid)).toEqual({ state: 'OPEN', unreadCount: 1, isWaiting: true });
        expect(await status(dora)).toMatchObject({ isWaiting: true });
        expect(await status('15550002005')).toEqual({ state: 'OPEN', unreadCount: 0, isWaiting: false });
        expect(await gap()).toMatchObject({ result: 'ALL', wrote: 3, waiting: 2 });

        // The same pieces again change nothing.
        await chunk(100, [thread(ann, text('a2', ann, 'Are you open?', HOUR), text('a3', ann, 'Hello?', HOUR / 2))]);
        expect((await chat(ann)).unreadCount).toBe(2);
      });

      it('shows in the list what the customer asked, not what the phone said by itself', async () => {
        await outAndBack();
        await chunk(100, [thread(ann, text('g1', ann, 'Are you open?', HOUR), text('g2', SHOP, 'Thanks, we answer soon', HOUR - 1000))]);
        expect(await db.message.count({ where: { isAutomatic: true } })).toBe(1);
        expect((await chat(ann)).lastMessagePreview).toBe('Are you open?');
      });

      it.each(['resolved', 'open'])('forgets nobody when storing a piece fails halfway (%s chat)', async (state) => {
        await connect();
        await chunk(100, [thread(ann, text('a0', ann, 'thanks, bye', 2 * DAY))]);
        await db.conversation.updateMany({ data: { handledUntil: new Date(Date.now() - DAY) } }); // connected a day ago
        if (state === 'resolved') await chats.updateStatus(owner, (await chat(ann)).id, 'RESOLVED');
        await removed();
        await since(2 * HOUR, 3 * HOUR);
        await connect();
        const piece = () => chunk(100, [thread(ann, text('a1', ann, 'Are you open?', HOUR), text('a2', ann, 'Hello?', HOUR / 2))]);
        const crash = jest.spyOn(chats, 'markMissed').mockRejectedValueOnce(new Error('crash'));
        await expect(piece()).rejects.toThrow('crash');
        crash.mockRestore();
        await piece();
        expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 2, isWaiting: true });
        expect(await gap()).toMatchObject({ result: 'ALL', wrote: 1, waiting: 1 });
      });

      it('counts a missed message once when Meta sends it live as well, also after somebody read it', async () => {
        await outAndBack();
        await chunk(100, [thread(ann, text('a1', ann, 'Are you open?', HOUR)), thread(ben, text('b1', ben, 'Hi', HOUR))]);
        await wroteAgo('a1', ann, 'Are you open?', HOUR);
        expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 1, isWaiting: true });
        await chats.markRead(owner, (await chat(ben)).id);
        await chats.updateStatus(owner, (await chat(ben)).id, 'RESOLVED');
        await wroteAgo('b1', ben, 'Hi', HOUR);
        expect(await status(ben)).toEqual({ state: 'RESOLVED', unreadCount: 0, isWaiting: false });
      });

      describe('and a customer sent only a photo or voice message', () => {
        const held = { from: ann, id: 'p1', timestamp: seconds(HOUR), type: 'media_placeholder' };
        const file = { ...held, type: 'audio', audio: { id: 'media-1', mime_type: 'audio/ogg' } };
        const placeholder = () => chunk(100, [thread(ann, held)]);
        const itsFile = () => on('history', { messages: [file] });

        it.each([
          ['resolved', 'before'], ['resolved', 'after'], ['open', 'before'], ['open', 'after'],
        ])('shows it as new in a chat that was %s, when the placeholder comes %s the file', async (state, when) => {
          await connect();
          await chunk(100, [thread(ann, text('a0', ann, 'thanks, bye', 2 * DAY))]);
          await db.conversation.updateMany({ data: { handledUntil: new Date(Date.now() - DAY) } });
          if (state === 'resolved') await chats.updateStatus(owner, (await chat(ann)).id, 'RESOLVED');
          await removed();
          await since(2 * HOUR, 3 * HOUR);
          await connect();
          for (const step of when === 'before' ? [placeholder, itsFile] : [itsFile, placeholder]) await step();
          expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 1, isWaiting: true });
          expect((await chat(ann)).messages.at(-1)).toMatchObject({ type: 'AUDIO' });
          expect(await gap()).toMatchObject({ result: 'ALL', wrote: 1, waiting: 1 });
        });

        it.each([[true], [false]])('counts it once when Meta also sends it live (missed: %s)', async (isMissed) => {
          if (isMissed) await outAndBack();
          else await connect();
          await placeholder();
          expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: isMissed ? 1 : 0, isWaiting: isMissed });
          await on('messages', { messages: [file] });
          expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 1, isWaiting: true });
          expect((await chat(ann)).messages[0]).toMatchObject({ type: 'AUDIO' });
        });
      });

      it('counts only what came after an answer on the phone that arrives in a later piece', async () => {
        await outAndBack();
        await chunk(50, [thread(ann, text('a1', ann, 'Are you open?', HOUR))]);
        await inbound('a3', ann, 'And tomorrow?');
        expect((await chat(ann)).unreadCount).toBe(2);
        await chunk(100, [thread(ann, text('a2', SHOP, 'Yes', HOUR / 2))], 2);
        expect(await status(ann)).toEqual({ state: 'OPEN', unreadCount: 1, isWaiting: true });
      });

      it('keeps an unfinished check when it stops again, for the whole time', async () => {
        const notShared = () => on('history', { history: [{ errors: [{ code: 2593109 }] }] });
        const admin = await person(orgId, Role.ADMIN);
        const id = await outAndBack();
        await notShared();
        const first = (await gap())!;
        await outages.setChecker(orgId, id, first.id, admin.userId);
        await outages.hide(owner, id, first.id, 'NOT_SHARED');
        await removed();
        await connect();
        await notShared();
        const both = (await gap())!;
        expect(both).toMatchObject({ result: 'NOT_SHARED', checkerId: admin.userId, from: first.from, isHidden: false });
        expect(both.to.getTime()).toBeGreaterThan(first.to.getTime());

        // Whoever only knew the first one has not checked the second.
        await outages.setChecked(orgId, id, first.id, owner.userId);
        expect((await gap())!.from.getTime()).toBeGreaterThan(first.from.getTime());
        await db.numberOutage.updateMany({ data: { checkedAt: null } });
        await outages.setChecker(orgId, id, both.id, owner.userId);
        expect((await ask(id)).map((o) => o.checkerId)).toEqual([owner.userId, owner.userId]);
        await outages.setChecked(orgId, id, both.id, owner.userId);
        expect(await gap()).toBeNull();
        expect((await ask(id)).every((o) => o.checkedAt)).toBe(true);
      });

      it('counts only the chats a person may see', async () => {
        const id = await outAndBack();
        await assign(id);
        await chunk(100, [thread(ann, text('a1', ann, 'Hi', HOUR)), thread(ben, text('b1', ben, 'Hi', HOUR))]);
        await db.conversationAssignment.create({
          data: { organizationId: orgId, conversationId: (await chat(ann)).id, userId: owner.userId, assignedById: owner.userId },
        });
        expect((await gap(owner))!.wrote).toBe(2);
        expect((await gap(agent))!.wrote).toBe(1);
      });

      it('takes everything as handled when the number was not out', async () => {
        await connect();
        await connect();
        await chunk(100, [thread(ann, text('a1', ann, 'Hi', HOUR))]);
        expect(await status(ann)).toMatchObject({ unreadCount: 0, isWaiting: false });
        expect(await gap()).toBeNull();
      });

      it.each([
        ['some chats could not be read', 'PART', () => chunk(100, [thread(ann, text('a1', ann, 'Hi', HOUR), { from: ann, id: '', type: 'text' })])],
        ['the chats were not shared', 'NOT_SHARED', () => on('history', { history: [{ errors: [{ code: 2593109 }] }] })],
        ['Meta stopped halfway', 'NOTHING', async () => {
          await chunk(40, [thread(ann, text('a1', ann, 'Hi', HOUR))]);
          await db.phoneImport.updateMany({ data: { startedAt: new Date(Date.now() - 3 * DAY), lastEventAt: new Date(Date.now() - 2 * DAY) } });
          await db.numberOutage.updateMany({ data: { endedAt: (await db.phoneImport.findFirstOrThrow()).startedAt } });
          await imports.sweep();
        }],
      ])('says when %s', async (_, result, happen) => {
        await outAndBack();
        await happen();
        expect(await gap()).toMatchObject({ result });
      });

      it('says so when nothing can be fetched', async () => {
        const { id } = await connect();
        await removed();
        await since(2 * HOUR);
        meta.broken = { path: 'smb_app_data', status: 400 };
        await connect();
        for (let i = 0; i < 9; i++) {
          await db.phoneImport.update({ where: { whatsappNumberId: id }, data: { nextTryAt: new Date(0) } });
          await imports.sweep();
        }
        expect(await gap()).toMatchObject({ result: 'NOTHING' });
        // The next complete import fills this gap too, and its customers are new.
        meta.broken = null;
        await connect();
        await chunk(100, [thread(ann, text('a1', ann, 'Hi', HOUR))]);
        expect(await status(ann)).toMatchObject({ unreadCount: 1, isWaiting: true });
        expect(await gap()).toMatchObject({ result: 'ALL', wrote: 1 });
      });

      it('fetches nothing when the phone comes back by itself', async () => {
        await connect();
        const account = (eventName: string) => deliver(event('account_update', { event: eventName }));
        meta.accounts.get(waba)!.phones[0].platform_type = 'NOT_APPLICABLE';
        await account('ACCOUNT_OFFBOARDED');
        expect((await outage())!.cause).toBe('REREGISTERED');
        await since(HOUR);
        meta.accounts.get(waba)!.phones[0].platform_type = 'CLOUD_API';
        await account('ACCOUNT_RECONNECTED');
        expect(await outage()).toBeNull();
        expect(await gap()).toMatchObject({ result: 'NOTHING', checkerId: owner.userId });
      });

      it('goes on fetching when Meta says once more that it works', async () => {
        await outAndBack();
        await deliver(event('account_update', { event: 'ACCOUNT_RECONNECTED' }));
        expect(await gap()).toMatchObject({ result: 'FETCHING' });
      });

      it('keeps what is still missing next to a new loss', async () => {
        const id = await outAndBack();
        await removed('PRIMARY_INACTIVITY');
        const [number] = await listed();
        expect(number).toMatchObject({ outage: { cause: 'PHONE_UNUSED' }, gap: { result: 'NOTHING' } });
        await connect();
        expect((await ask(id)).map((o) => o.result)).toEqual(['NOTHING', 'FETCHING']);
        await chunk(100, [thread(ann, text('a1', ann, 'Hi', HOUR))]);
        expect((await ask(id)).map((o) => o.result)).toEqual(['ALL', 'ALL']);
        expect(await status(ann)).toMatchObject({ unreadCount: 1, isWaiting: true });
      });

      it('one person looks on the phone: whoever connected it, or another owner or admin', async () => {
        const { id } = await connect();
        const admin = await person(orgId, Role.ADMIN);
        await removed();
        await phoneApp.connect({ organizationId: orgId, code: onboard(), wabaId: waba, phoneNumberId: phoneId, userId: admin.userId });
        await on('history', { history: [{ errors: [{ code: 2593109 }] }] });
        const { id: gapId } = (await gap())!;
        expect(await gap()).toMatchObject({ checkerId: admin.userId, checkerName: 'Person ADMIN' });

        await expect(outages.setChecker(orgId, id, gapId, agent.userId)).rejects.toThrow(/owner or an admin/);
        await outages.setChecker(orgId, id, gapId, owner.userId);
        expect((await gap())!.checkerId).toBe(owner.userId);
        // Being asked shows it again to somebody who had closed it.
        const seen = async () => (await outages.addTo(admin, await numbers.list(admin)))[0].gap;
        await outages.hide(admin, id, gapId, 'NOT_SHARED');
        expect(await seen()).toMatchObject({ isHidden: true });
        await outages.setChecker(orgId, id, gapId, admin.userId);
        expect(await seen()).toMatchObject({ isHidden: false });
        // An admin who became an agent cannot look any more: then nobody does.
        await db.membership.update({ where: { id: admin.membershipId }, data: { role: Role.AGENT } });
        expect(await gap()).toMatchObject({ checkerId: null, checkerName: null });

        await outages.setChecked(orgId, id, gapId, owner.userId);
        await outages.setChecked(orgId, id, gapId, owner.userId);
        expect(await gap()).toBeNull();
      });

      it('shows the gap in its chats, to those who may read them', async () => {
        const { id } = await connect();
        await inbound('w1', ann, 'before');
        await db.message.updateMany({ data: { createdAt: new Date(Date.now() - 3 * HOUR) } });
        const { id: chatId } = await chat(ann);
        expect(await chats.gaps(owner, chatId)).toEqual([]);
        await removed();
        await since(2 * HOUR, 3 * HOUR);
        expect(await chats.gaps(owner, chatId)).toEqual([]);
        await connect();
        await on('history', { history: [{ errors: [{ code: 2593109 }] }] });
        const [seen] = await chats.gaps(owner, chatId);
        expect(seen).toMatchObject({ result: 'NOT_SHARED', checkedAt: null, checkedByName: null });
        expect(seen.to.getTime() - seen.from.getTime()).toBeGreaterThan(2 * HOUR);
        await outages.setChecked(orgId, id, seen.id, owner.userId);
        expect(await chats.gaps(owner, chatId)).toMatchObject([{ checkedByName: 'Person OWNER' }]);
        await expect(chats.gaps(agent, chatId)).rejects.toThrow();
        await expect(chats.gaps(await person(await organization(), Role.OWNER), chatId)).rejects.toThrow();
      });

      it('says why nobody can answer from here', async () => {
        const block = async () => (await chats.list(owner, { page: 1, limit: 10 } as ListConversationsQueryDto)).data[0].replyBlock;
        await connect();
        await chunk(100, [thread(ann, text('a1', ann, 'old', DAY))]);
        expect(await block()).toBe('NOT_YET');
        await inbound('a2', ann, 'new');
        expect(await block()).toBeNull();
        await removed();
        await since(2 * HOUR);
        await connect();
        expect(await block()).toBe('NOT_SINCE');
        await inbound('a3', ann, 'again');
        expect(await block()).toBeNull();
        const twoDaysAgo = new Date(Date.now() - 2 * DAY);
        await db.phoneImport.updateMany({ data: { startedAt: twoDaysAgo } });
        await db.conversation.updateMany({ data: { customerWroteAt: new Date(Date.now() - DAY - 1000) } });
        expect(await block()).toBe('TOO_LATE');
      });
    });

    it('with a refused token can only not send, so nothing is missing afterwards', async () => {
      onboard();
      meta.tokens.set(`typed-${waba}`, waba);
      const { id } = await numbers.connectMeta(orgId, {
        wabaId: waba, phoneNumberId: phoneId, displayPhone: '+15550001000', displayName: 'Shop', accessToken: `typed-${waba}`,
      });
      await inbound('w1', ann, 'Hello');
      meta.broken = { path: 'subscribed_apps', status: 401, code: 190 };
      await numbers.receiveFromMeta(orgId, id);
      expect((await outage())!.cause).toBe('ACCESS');
      // Messages stop as well: that is worse, and counts from now.
      await since(2 * HOUR);
      meta.broken = { path: 'subscribed_apps', status: 403, code: 200 };
      await numbers.receiveFromMeta(orgId, id);
      expect((await outage())!.cause).toBe('META');
      expect(Date.now() - (await outage())!.since.getTime()).toBeLessThan(HOUR);
      meta.broken = null;
      await numbers.receiveFromMeta(orgId, id);
      expect(await outage()).toBeNull();
      expect(await gap()).toMatchObject({ result: 'NOTHING', checkerId: null }); // it is on no phone

      await db.numberOutage.deleteMany();
      meta.broken = { path: 'subscribed_apps', status: 401, code: 190 };
      await numbers.receiveFromMeta(orgId, id);
      meta.broken = null;
      await numbers.receiveFromMeta(orgId, id);
      expect([await outage(), await gap()]).toEqual([null, null]);
    });

    it('on no phone says only what the last time may have cost, because nobody can check the others', async () => {
      onboard();
      meta.tokens.set(`typed-${waba}`, waba);
      const { id } = await numbers.connectMeta(orgId, {
        wabaId: waba, phoneNumberId: phoneId, displayPhone: '+15550001000', displayName: 'Shop', accessToken: `typed-${waba}`,
      });
      await inbound('w1', ann, 'Hello');
      const outFor = async (ms: number) => {
        meta.broken = { path: 'subscribed_apps', status: 403, code: 200 };
        await numbers.receiveFromMeta(orgId, id);
        await since(ms, ms);
        meta.broken = null;
        await numbers.receiveFromMeta(orgId, id);
      };
      await outFor(HOUR);
      await db.numberOutage.updateMany({ data: { startedAt: new Date(Date.now() - 4 * DAY), lastMessageAt: null, endedAt: new Date(Date.now() - 4 * DAY + HOUR) } });
      await outFor(HOUR);
      expect(Date.now() - (await gap())!.from.getTime()).toBeLessThan(2 * HOUR);
    });

    it('with a QR code comes back at once without a word, and later with what the phone gives', async () => {
      const { id } = await numbers.create(orgId, {
        provider: 'UNOFFICIAL', phoneNumberId: `s${++serial}`, displayPhone: '+15550009000', displayName: 'QR', accessToken: 't', isConnected: true,
      });
      const drop = () => numbers.setConnected(orgId, id, false, { kind: 'lost', cause: 'QR', at: new Date() });
      const back = () => numbers.setConnected(orgId, id, true, { kind: 'back', at: new Date(), fetching: true });
      await drop();
      expect((await outage())!.cause).toBe('QR');
      expect(await numbers.hasMissed(id)).toBe(false);
      await back();
      expect(await db.numberOutage.count()).toBe(0);

      await drop();
      await since(HOUR);
      expect(await numbers.hasMissed(id)).toBe(true);
      await back();
      expect(await gap()).toMatchObject({ result: 'FETCHING', checkerId: owner.userId });
      await numbers.recordFetched(orgId, id, 'PART');
      expect(await gap()).toMatchObject({ result: 'PART' });
    });
  });
});
