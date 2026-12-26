import { Logger } from '@nestjs/common';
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
import { MessagesService } from 'src/messages/messages.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import type { WebhookEventData, WebhookJobData, WebhookSource } from 'src/queues/queue.constants';
import { AccountProcessor } from 'src/webhooks/account.processor';
import { splitByKind } from 'src/webhooks/cloud-events';
import { HistoryProcessor } from 'src/webhooks/history.processor';
import { WebhookInboxService } from 'src/webhooks/webhook-inbox.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { EmbeddedSignupService } from 'src/whatsapp-numbers/embedded-signup.service';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { PhoneImportService } from 'src/whatsapp-numbers/phone-import.service';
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

  beforeAll(async () => {
    env.META_GRAPH_API_URL = await meta.start();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    const urls = { toClientUrl: (_id: string, url: string | null) => url };
    chats = new ConversationsService(db as never, urls as never, realtime as never);
    const assignments = new AssignmentsService(db as never, chats, realtime as never);
    numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, files as never, whatsapp);
    imports = new PhoneImportService(db as never, chats, realtime as never, credentials, whatsapp);
    phoneApp = new PhoneAppService(config, db as never, numbers, imports, whatsapp, credentials);
    liveWith = (inbox) => new WebhookProcessor(
      db as never, chats, assignments, realtime as never, config, none, storage as never, credentials,
      mediaQueue as never, phoneApp, inbox,
    );
    live = liveWith(none);
    embeddedSignup = new EmbeddedSignupService(config, numbers, whatsapp);
    account = new AccountProcessor(db as never, phoneApp, none);
    history = new HistoryProcessor(db as never, chats, new ImportedChatsService(db as never, chats), realtime as never, imports, phoneApp, mediaQueue as never, none);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, storage as never, credentials);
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
  /** Connect the usual number, and wait until names and chats have been asked for. */
  const connect = async (organizationId = orgId, phoneNumberId: string | undefined = phoneId) => {
    const asked = jest.spyOn(imports, 'ask');
    const dto = await phoneApp.connect({ organizationId, code: onboard(), wabaId: waba, phoneNumberId });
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
  const inbound = (id: string, from: string, body: string) =>
    on('messages', { contacts: [{ wa_id: from, profile: { name: 'Their own name' } }], messages: [text(id, from, body)] });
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
      const dto = await phoneApp.connect({ organizationId: orgId, code, wabaId: waba });
      expect(dto.phoneNumberId).toBe(phoneId);
    });

    it('does not guess between two numbers', async () => {
      const last_onboarded_time = '2026-12-01T00:00:00+0000';
      onboard({ id: '1', display_phone_number: '+1 555 1', last_onboarded_time });
      const code = onboard({ id: '2', display_phone_number: '+1 555 2', last_onboarded_time });
      await expect(phoneApp.connect({ organizationId: orgId, code, wabaId: waba })).rejects.toThrow(/more than one number/);
      expect(meta.accounts.get(waba)!.subscribed).toBe(false);
    });

    it("refuses ids that the customer's own access does not confirm", async () => {
      const code = onboard();
      meta.onboard('666', { id: '667', display_phone_number: '+1 555 6' });
      await expect(
        phoneApp.connect({ organizationId: orgId, code, wabaId: '666', phoneNumberId: '667' }),
      ).rejects.toThrow(/did not confirm/);
      await expect(
        phoneApp.connect({ organizationId: orgId, code: onboard(), wabaId: waba, phoneNumberId: '667' }),
      ).rejects.toThrow(/Nothing was connected/);
      expect(meta.calls.filter((c) => c.includes('subscribed_apps'))).toEqual([]);
      expect(await db.whatsAppNumber.count()).toBe(0);
    });

    it('refuses a number that is not in the phone app', async () => {
      const code = onboard({ id: phoneId, display_phone_number: '+1 555', is_on_biz_app: false });
      await expect(
        phoneApp.connect({ organizationId: orgId, code, wabaId: waba, phoneNumberId: phoneId }),
      ).rejects.toThrow(/not in the WhatsApp Business app/);
    });

    it('says so when the code was used or ran out of time', async () => {
      await expect(phoneApp.connect({ organizationId: orgId, code: 'old', wabaId: waba })).rejects.toThrow(/ran out of time/);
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
          phoneApp.connect({ organizationId, code, wabaId: waba, phoneNumberId: phoneId }),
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

    it('appear once and end the waiting time', async () => {
      await connect();
      await inbound('w1', customer, 'Are you open?');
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
      const second = await phoneApp.connect({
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
      await inbound('w1', customer, 'Hello?');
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
      await phoneApp.connect({ organizationId: orgId, wabaId: waba, phoneNumberId: '555779', code });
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
    await phoneApp.connect({ organizationId: orgId, wabaId: waba, phoneNumberId: '555778', code });
    const mine = waba;
    waba = `7${++serial}`;
    phoneId = `9${++serial}`;
    const other = await organization();
    await phoneApp.connect({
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
    const deleteNumber = (id: string) => {
      const none = {} as never;
      const unofficial = { logoutBeforeDelete: jest.fn() } as never;
      return new WhatsAppNumbersController(numbers, embeddedSignup, none, unofficial, none, phoneApp).remove(owner, id);
    };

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
      const inbox = new WebhookInboxService(db as never, none, none, none);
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

    it('sets aside reactions, edits and messages sent from the phone, in the middle of others', async () => {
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
      expect(await aside()).toEqual(['h1', 'h2', 'h3']);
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
      const inbox = new WebhookInboxService(db as never, queue as never, other as never, other as never);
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
          numbers.create(orgId, { phoneNumberId, wabaId: waba, displayPhone: `+${phoneNumberId}`, displayName: 'N', accessToken: 't' });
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
      await expect(phoneApp.connect({ ...params, code })).rejects.toThrow(message);
      expect(await db.whatsAppNumber.count()).toBe(0);
      expect(subscribed()).toBe(false);
      meta.broken = null;
      expect((await phoneApp.connect({ ...params, code: onboard() })).isConnected).toBe(true);
    });

    it('puts a number that was here before back as it was', async () => {
      const { id } = await connect();
      await phoneApp.disconnect(orgId, id);
      const before = await row(id);
      meta.broken = { path: 'subscribed_apps', status: 400 };
      phoneId = `9${++serial}`;
      const code = onboard();
      await expect(phoneApp.connect({ organizationId: orgId, wabaId: waba, phoneNumberId: phoneId, code })).rejects.toThrow();
      expect({ ...(await row(id)), updatedAt: null }).toEqual({ ...before, updatedAt: null });
    });

    it('keeps the number, and its messages, when saving fails after Meta has started', async () => {
      const save = jest.spyOn(numbers, 'finishLink').mockRejectedValueOnce(new Error('database is down'));
      const code = onboard();
      await expect(phoneApp.connect({ organizationId: orgId, wabaId: waba, phoneNumberId: phoneId, code })).rejects.toThrow();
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
      const inbox = new WebhookInboxService(db as never, none, none, none);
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

    it('has no limit we know of for other numbers', async () => {
      await numbers.create(orgId, { phoneNumberId: phoneId, displayName: 'Desk', displayPhone: '+1 555', accessToken: 't' });
      await inbound('w1', customer, 'Hello');
      expect(await state()).toEqual({ canReply: true, canReplyUntil: null });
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
      const second = await phoneApp.connect({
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
});
