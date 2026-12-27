import { Logger } from '@nestjs/common';
import { PrismaClient, Role, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { LONG_TX } from 'src/conversations/again';
import { ConversationsService } from 'src/conversations/conversations.service';
import { newerIdOf } from 'src/conversations/customer-identity';
import { ImportedChatsService } from 'src/conversations/imported-chats.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MessagesController } from 'src/messages/messages.controller';
import { MessagesService } from 'src/messages/messages.service';
import { ReactionsService } from 'src/messages/reactions.service';
import { AWAY, WELCOME } from 'src/number-hours/automatic';
import { RemindersService } from 'src/reminders/reminders.service';
import { playIn } from 'src/webhooks/messages-without-number';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const files = { save: async () => 'media/a.png', read: async () => ({ data: PNG, mimeType: 'image/png' }), remove: async () => undefined };
/** Made-up numbers and WhatsApp ids of one person. */
const ANN = '15550003001';
const NEW = '15550003002';
const ID = 'US.4400000001';
const NEXT_ID = 'US.4400000002';
const ago = (ms: number) => new Date(Date.now() - ms);
const unix = (at: Date) => String(Math.floor(at.getTime() / 1000));
const settled = () => new Promise((done) => setTimeout(done, 60));

interface Who {
  number?: string;
  id?: string;
  username?: string;
}
const BOTH: Who = { number: ANN, id: ID };
const HIDDEN: Who = { id: ID, username: 'ann.lee' };

databaseSuite('customers who hide their phone number', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up', REPLY_TOOLS_ENABLED: true };
  let db: PrismaClient;
  let chats: ConversationsService;
  let assignments: AssignmentsService;
  let api: MessagesController;
  let live: WebhookProcessor;
  let alerts: LiveAlertsService;
  let reminders: RemindersService;
  const realtime = {
    emitConversationUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitConversationAssigned: jest.fn(), emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(), emitNumberUpdated: jest.fn(), emitChatsJoined: jest.fn(), emitNoteCreated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]), emitAlert: jest.fn(),
  };
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let sam: AuthenticatedUser;
  let alex: AuthenticatedUser;
  let desk: WhatsAppNumber;
  let posted: { from: string; body: Record<string, any>; id: string }[] = [];

  const member = async (organizationId: string, name: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `h${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async (): Promise<AuthenticatedUser> => {
    const org = await db.organization.create({ data: { name: 'O', slug: `h${++serial}` } });
    return member(org.id, 'Olivia Stone', Role.OWNER);
  };
  const add = async (more: Partial<Prisma.WhatsAppNumberUncheckedCreateInput> = {}): Promise<WhatsAppNumber> => {
    const id = `7${++serial}`;
    meta.onboard('waba', { id, display_phone_number: `+${id}` });
    meta.tokens.set(`t-${id}`, 'waba');
    return db.whatsAppNumber.create({
      data: {
        organizationId: owner.organizationId, provider: 'META', phoneNumberId: id, wabaId: 'waba', displayPhone: `+${id}`,
        displayName: 'Desk', accessToken: `t-${id}`, metaLink: 'RECEIVING', ...more,
      },
    });
  };
  const staff = (user: AuthenticatedUser, number = desk) =>
    db.numberAssignment.create({ data: { organizationId: user.organizationId, whatsappNumberId: number.id, userId: user.userId } });
  const on = (value: object, number = desk, wabaId = 'waba') =>
    live.process({
      data: {
        kind: 'meta', source: number.provider === 'META' ? 'META' : 'THREESIXTYDIALOG', receivedAt: new Date().toISOString(),
        payload: { object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{ field: 'messages', value: { metadata: { phone_number_id: number.phoneNumberId }, ...value } }] }] },
      },
      attemptsMade: 0, opts: {},
    } as never);
  const event = ({ number, id, username }: Who, message: object, at = new Date()) => ({
    contacts: [{ ...(number && { wa_id: number }), ...(id && { user_id: id }), profile: { name: 'Ann Lee', ...(username && { username }) } }],
    messages: [{ ...(number && { from: number }), ...(id && { from_user_id: id }), id: `w${++serial}`, timestamp: unix(at), ...message }],
  });
  /** Returns the id of the message here. */
  const write = async (who: Who, body: string, at = new Date(), number = desk, more: object = {}): Promise<string> => {
    const value = event(who, { type: 'text', text: { body }, ...more }, at);
    await on(value, number);
    return (await db.message.findFirstOrThrow({ where: { waMessageId: value.messages[0]!.id } })).id;
  };
  const notice = (system: object, more: object = { from: ANN }, number = desk, wabaId = 'waba') =>
    on({ messages: [{ id: `w${++serial}`, timestamp: unix(new Date()), type: 'system', system, ...more }] }, number, wabaId);
  const chatOf = async (messageId: string) => (await db.message.findUniqueOrThrow({ where: { id: messageId } })).conversationId;
  const conversations = (number = desk) => db.conversation.findMany({ where: { whatsappNumberId: number.id }, orderBy: { createdAt: 'asc' }, include: { contact: true, assignment: true } });
  const see = (id: string, user = owner) => chats.get(user, id);
  const texts = async (id: string) => (await chats.listMessages(owner, id, { limit: 50 } as never)).map((m) => m.text);
  const kinds = async (id: string, user = owner) => (await chats.events(user, id)).map((e) => e.kind);
  const send = (id: string, text: string, user = owner, more: object = {}) => api.send(user, id, { text, clientId: `c${++serial}`, ...more } as never);
  const give = (id: string, to: AuthenticatedUser | null, by = owner) => (to ? assignments.assign(by, id, to.userId) : assignments.unassign(by, id));
  /** Given out by the app, as for a new chat. */
  const deal = (conversationId: string, to: AuthenticatedUser) =>
    db.conversationAssignment.upsert({
      where: { conversationId }, create: { organizationId: to.organizationId, conversationId, userId: to.userId, isAutomatic: true },
      update: { userId: to.userId, isAutomatic: true, assignedById: null },
    });
  /** Ann's chat from when we knew her number, and the one from when she hid it. */
  const two = async (number = desk): Promise<[string, string]> => {
    const older = await chatOf(await write({ number: ANN }, 'From my number', ago(3 * HOUR), number));
    const newer = await chatOf(await write(HIDDEN, 'Hidden now', ago(2 * HOUR), number));
    await db.conversationAssignment.deleteMany({ where: { conversationId: { in: [older, newer] } } });
    expect(newer).not.toBe(older);
    return [older, newer];
  };
  const prove = (body = 'It is me') => write({ ...HIDDEN, number: ANN }, body);

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    env.META_GRAPH_API_URL = await meta.start();
    meta.onSend = (from, body, id) => void posted.push({ from, body, id });
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const cloud = new MetaCloudProvider(config);
    const whatsapp = new WhatsAppService(config, cloud, none, none);
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never, config);
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    const free = new FreeRepliesService(db as never, realtime as never);
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, free);
    const messages = new MessagesService(db as never, chats, whatsapp, realtime as never, files as never, credentials, numbers, blocks, none, none);
    api = new MessagesController(messages, none, new ReactionsService(db as never, chats, messages, whatsapp, realtime as never), chats, config);
    assignments = new AssignmentsService(db as never, chats, realtime as never);
    alerts = new LiveAlertsService(db as never, realtime as never);
    reminders = new RemindersService(db as never, chats, alerts);
    live = new WebhookProcessor(
      db as never, chats, assignments, realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, { isUnwanted: () => false } as never, numbers, blocks, alerts,
      { customerWrote: () => Promise.resolve() } as never, free, none, none,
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
    env.HIDDEN_NUMBERS_ENABLED = true;
    Object.assign(meta, { calls: [], broken: null, onRequest: null });
    await db.organization.deleteMany();
    owner = await workspace();
    desk = await add();
    sam = await member(owner.organizationId, 'Sam Reed', Role.AGENT);
    alex = await member(owner.organizationId, 'Alex Moore', Role.AGENT);
    posted = [];
  });

  describe('a chat without a number', () => {
    it('is one chat, with the username and without anything that looks like a number', async () => {
      const id = await chatOf(await write(HIDDEN, 'Hello'));
      expect(await chatOf(await write(HIDDEN, 'Are you there?'))).toBe(id);
      const { contact } = await see(id);
      expect(contact).toMatchObject({ waId: '', username: 'ann.lee', profileName: 'Ann Lee', hidden: { tail: '0001', askedAt: null, waits: false } });
      expect((await conversations())[0]!.contact.waId).not.toMatch(/\d/);
      // Without an @, or with it, and never by digits.
      for (const [q, found] of [['ann.lee', 1], ['@ann.lee', 1], ['4400000001', 0], ['hidden', 0]] as const) {
        expect((await chats.list(owner, { page: 1, limit: 10, q } as never)).data).toHaveLength(found);
      }
    });

    it('is told in a pop-up like in the list, without the value we keep in place of a number', async () => {
      await write(HIDDEN, 'Hello');
      const [, , alert] = realtime.emitAlert.mock.calls.find((c) => c[1] === owner.userId)!;
      expect(alert).toMatchObject({ kind: 'MESSAGE', contact: { waId: '', profileName: 'Ann Lee', username: 'ann.lee', hidden: { tail: '0001' } } });
      expect(JSON.stringify(alert)).not.toContain('hidden:');
    });

    it('without a name is found by the end of the id, which stands in its place', async () => {
      const count = async (q: string): Promise<number> => (await chats.list(owner, { page: 1, limit: 10, q } as never)).data.length;
      await write({ id: 'US.13491ab7c' }, 'Hello');
      expect(await count('AB7C')).toBe(0); // called by the name
      await db.contact.updateMany({ data: { profileName: null } });
      await write(HIDDEN, 'Hello'); // has names, and ends in 0001
      for (const q of ['AB7C', 'ab7c', '··AB7C', 'Customer ID ··AB7C']) expect([q, await count(q)]).toEqual([q, 1]);
      for (const q of ['0001', 'B7C', '1AB7C', 'Customer ID']) expect([q, await count(q)]).toEqual([q, 0]);
    });

    it('says when the username changed or is gone, and leaves it alone when nothing is said', async () => {
      const id = await chatOf(await write(HIDDEN, 'Hello'));
      await write({ id: ID, username: 'ann.new' }, 'Hello');
      expect((await see(id)).contact.username).toBe('ann.new');
      await on({ messages: event({ id: ID }, { type: 'text', text: { body: 'x' } }).messages });
      expect((await see(id)).contact.username).toBe('ann.new');
      await write({ id: ID }, 'Hello');
      expect((await see(id)).contact.username).toBeNull();
    });

    it('is answered by id: text, reaction and another try', async () => {
      const asked = await write(HIDDEN, 'Hello');
      const id = await chatOf(asked);
      meta.broken = { path: '/messages', status: 429 };
      const failed = await send(id, 'Hi');
      meta.broken = null;
      await api.retry(owner, id, failed.id);
      await api.react(owner, id, asked, { emoji: '👍' });
      expect(posted.map((p) => p.body.type)).toEqual(['text', 'reaction']);
      for (const { body } of posted) {
        expect(body.recipient).toBe(ID);
        expect(body).not.toHaveProperty('to');
      }
    });

    it('is the same chat when the customer hides the number later, and replies go on to the number', async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      expect(await chatOf(await write(HIDDEN, 'Hidden'))).toBe(id);
      await send(id, 'Hi');
      expect(posted[0]!.body).toMatchObject({ to: `+${ANN}` });
      expect((await see(id)).contact).toMatchObject({ waId: ANN, hidden: null });
    });

    it('gets the number in the same chat when WhatsApp says it, with a message or with a tick', async () => {
      const id = await chatOf(await write(HIDDEN, 'Hello'));
      expect(await chatOf(await write(BOTH, 'Hello'))).toBe(id);
      expect((await see(id)).contact).toMatchObject({ waId: ANN, hidden: null });

      const other = await chatOf(await write({ id: 'US.77' }, 'Hello'));
      await send(other, 'Hi');
      const { id: sent } = posted.at(-1)!;
      await on({ contacts: [{ wa_id: NEW, user_id: 'US.77' }], statuses: [{ id: sent, status: 'delivered', timestamp: unix(new Date()), recipient_user_id: 'US.77' }] });
      expect((await see(other)).contact).toMatchObject({ waId: NEW, hidden: null });
    });

    it('keeps two workspaces apart', async () => {
      const mine = await chatOf(await write(BOTH, 'Hello'));
      const first = owner;
      owner = await workspace();
      const theirs = await add();
      const other = await chatOf(await write(HIDDEN, 'Hello', new Date(), theirs));
      expect(other).not.toBe(mine);
      expect((await see(other)).contact.waId).toBe('');
      await expect(see(mine)).rejects.toThrow('Not Found');
      await expect(chats.events(owner, mine)).rejects.toThrow('Not Found');
      owner = first;
    });

    it('that waited while this was switched off makes no sound, but stands there unread with the real time', async () => {
      env.HIDDEN_NUMBERS_ENABLED = false;
      const wrote = ago(2 * DAY);
      for (let i = 0; i < 5; i++) await on(event({ id: `US.9${i}` }, { type: 'text', text: { body: 'I am new' } }, wrote));
      await on(event({ id: 'US.99' }, { type: 'text', text: { body: 'Just now' } }, ago(MINUTE)));
      expect(await conversations()).toEqual([]);

      env.HIDDEN_NUMBERS_ENABLED = true;
      await playIn(db as never);
      for (const { data } of await db.webhookEvent.findMany({ orderBy: { receivedAt: 'asc' } })) await live.process({ data, attemptsMade: 0, opts: {} } as never);
      await db.webhookEvent.deleteMany();
      const all = await conversations();
      expect(all.map((c) => c.unreadCount)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(all.filter((c) => c.waitingSince!.getTime() === Math.floor(wrote.getTime() / 1000) * 1000)).toHaveLength(5);
      expect(realtime.emitAlert.mock.calls.map(([, , alert]) => alert.text)).toEqual(['Just now']);
    });

    it('waits while switched off, only for somebody without a chat, and appears once it is on', async () => {
      const known = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
      env.HIDDEN_NUMBERS_ENABLED = false;
      expect(await chatOf(await write(HIDDEN, 'Hidden now'))).toBe(known);
      await on(event({ id: 'US.9' }, { type: 'text', text: { body: 'I am new' } }, ago(MINUTE)));
      expect(await conversations()).toHaveLength(1);
      expect(await db.messageWithoutNumber.count({ where: { whatsappNumberId: desk.id } })).toBe(1);

      env.HIDDEN_NUMBERS_ENABLED = true;
      await playIn(db as never);
      expect(await db.messageWithoutNumber.count({ where: { whatsappNumberId: desk.id } })).toBe(0);
      const [kept] = await db.webhookEvent.findMany({ orderBy: { receivedAt: 'desc' }, take: 1 });
      await live.process({ data: kept!.data, attemptsMade: 0, opts: {} } as never);
      const [, shown] = await conversations();
      expect(await texts(shown!.id)).toEqual(['I am new']);
      await db.webhookEvent.deleteMany();
    });
  });

  describe('asking for the number', () => {
    const card = (more: object = {}, phone: object = { phone: `+${ANN}`, wa_id: ANN }) => ({ type: 'contacts', contacts: [{ origin: 'contact_request', name: { formatted_name: 'Ann' }, phones: [phone], ...more }] });
    const ask = (id: string, text = 'Could you share your number?') => send(id, text, owner, { asksForNumber: true });

    it("sends WhatsApp's button, and the answer shows the number in the same chat", async () => {
      const id = await chatOf(await write(HIDDEN, 'Hello', ago(MINUTE)));
      expect(await ask(id)).toMatchObject({ asksForNumber: true, status: 'SENT' });
      expect(posted[0]!.body).toMatchObject({
        recipient: ID, type: 'interactive',
        interactive: { type: 'request_contact_info', body: { text: 'Could you share your number?' }, action: { name: 'request_contact_info' } },
      });
      expect((await see(id)).contact.hidden!.askedAt).toBeInstanceOf(Date);
      await on(event(HIDDEN, card()));
      expect(await see(id)).toMatchObject({ contact: { waId: ANN, hidden: null, numberShared: true }, unreadCount: 1, waitingSince: expect.any(Date) });
    });

    it('takes no number from any other card', async () => {
      const id = await chatOf(await write(HIDDEN, 'Hello', ago(MINUTE)));
      await on(event(HIDDEN, card())); // nobody asked
      await ask(id);
      await on(event(HIDDEN, card({ origin: 'other' })));
      await on(event(HIDDEN, card({ origin: undefined })));
      await on(event(HIDDEN, { ...card(), contacts: [...card().contacts, ...card().contacts] }));
      expect((await see(id)).contact.waId).toBe('');
    });

    it('is refused where it makes no sense or is switched off, and counts as asked only when it went out', async () => {
      const known = await chatOf(await write(BOTH, 'Hello'));
      await expect(ask(known)).rejects.toThrow('You already have the number of this customer');
      const id = await chatOf(await write({ id: 'US.9' }, 'Hello'));
      await expect(ask(id, 'x'.repeat(1025))).rejects.toThrow('1,024 characters');
      env.HIDDEN_NUMBERS_ENABLED = false;
      expect(() => ask(id)).toThrow('Not Found');
      env.HIDDEN_NUMBERS_ENABLED = true;
      meta.broken = { path: '/messages', status: 400, code: 131009 };
      expect((await ask(id)).status).toBe('FAILED');
      expect((await see(id)).contact.hidden!.askedAt).toBeNull();
      expect(posted).toHaveLength(0);
    });
  });

  describe('another phone number', () => {
    const changed = { type: 'user_changed_number', user_id: NEXT_ID, previous_user_id: ID };

    describe('and one more after that, with the notices in the wrong order', () => {
      const LAST_ID = 'US.4400000003';
      const next = { type: 'user_changed_number', user_id: LAST_ID, previous_user_id: NEXT_ID };

      it('does not go back to a number they have left again', async () => {
        const id = await chatOf(await write(BOTH, 'Hello'));
        const later = await chatOf(await write({ id: NEXT_ID }, 'Hidden'));
        await notice({ ...next, wa_id: '15550003009' }, { from: NEW });
        await notice({ ...changed, wa_id: NEW });
        const [older, newer] = await conversations();
        expect([older!.id, newer!.id]).toEqual([id, later]);
        expect(newer).toMatchObject({ customerUserId: LAST_ID, contact: { waId: '15550003009' } });
        expect(older!.contact.waId).not.toMatch(/^\d/);
        await send(later, 'Hello again');
        expect(posted.at(-1)!.body.to).toBe('+15550003009');
        await expect(send(id, 'Hello again')).resolves.toMatchObject({ status: 'FAILED' });
        expect(posted).toHaveLength(1);
      });

      it.each([['hidden', { id: NEXT_ID }], ['with the number', { id: NEXT_ID, number: NEW }]])(
        'a late message with the old id finds them, also when we knew only the new one, %s',
        async (_, who) => {
          const id = await chatOf(await write(who, 'Hello'));
          await notice({ ...changed, wa_id: NEW });
          expect(await chatOf(await write(BOTH, 'From before', ago(HOUR)))).toBe(id);
          expect(await conversations()).toHaveLength(1);
          await send(id, 'Hi');
          expect(posted.at(-1)!.body.to).not.toBe(`+${ANN}`);
          expect(await kinds(id)).toEqual([]);
        },
      );

      it('a late message finds the new id also when only another number of ours knew it', async () => {
        const second = await add();
        await write({ id: LAST_ID }, 'Hidden', new Date(), second);
        await notice({ ...changed, wa_id: NEW });
        await notice({ ...next, wa_id: '15550003009' }, { from: NEW });
        const id = await chatOf(await write({ number: NEW, id: NEXT_ID }, 'From before', ago(HOUR)));
        await send(id, 'Hi');
        expect(posted.at(-1)!.body.to).toBeUndefined();
        expect(posted.at(-1)!.body.recipient).toBe(LAST_ID);
      });

      it('a late message finds the new id also when we knew neither of the two', async () => {
        await notice({ ...changed, wa_id: NEW });
        const id = await chatOf(await write(BOTH, 'From before', ago(HOUR)));
        await send(id, 'Hi');
        expect(posted.at(-1)!.body.to).toBeUndefined();
        expect(posted.at(-1)!.body.recipient).toBe(NEXT_ID);
        expect(await chatOf(await write({ id: NEXT_ID, number: NEW }, 'Hello'))).toBe(id);
      });

      it('and a notice changes nothing in another workspace, also when both know the customer', async () => {
        const theirs = await workspace();
        const number = await add({ organizationId: theirs.organizationId });
        const id = await chatOf(await write(BOTH, 'Hello', ago(HOUR), number));
        const here = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
        await notice(changed);
        expect((await see(here)).contact.waId).toBe('');
        expect((await see(id, theirs)).contact).toMatchObject({ waId: ANN, hidden: null });
        await db.conversation.deleteMany({ where: { id } });
        const again = await chatOf(await write(BOTH, 'Hello again', new Date(), number));
        expect((await see(again, theirs)).contact).toMatchObject({ waId: ANN, hidden: null });
        expect(await db.customerIdChange.findMany({ select: { organizationId: true, whatsappNumberId: true } })).toEqual([
          { organizationId: owner.organizationId, whatsappNumberId: desk.id },
        ]);
      });

      it('nor on a number of another business account, where the ids mean nothing', async () => {
        const other = await add({ wabaId: 'another' });
        await notice(changed);
        const id = await chatOf(await write(BOTH, 'Hello', new Date(), other));
        expect((await see(id)).contact.waId).toBe(ANN);
      });

      it('a circle has one answer wherever it begins, and a long way ends', async () => {
        const at = { organizationId: owner.organizationId, whatsappNumberId: desk.id };
        const change = (previousUserId: string, userId: string, minutes: number) =>
          db.customerIdChange.create({ data: { ...at, previousUserId, userId, at: ago((100 - minutes) * MINUTE) } });
        await change('US.a', 'US.b', 1);
        await change('US.b', 'US.c', 3);
        await change('US.c', 'US.a', 2);
        await change('US.0', 'US.a', 0);
        const newer = (id: string) => newerIdOf(db, at, id);
        expect([await newer('US.a'), await newer('US.b'), await newer('US.c'), await newer('US.0')]).toEqual(['US.c', 'US.c', null, 'US.c']);
        for (let i = 1; i < 60; i++) await change(`US.${i}`, `US.${i + 1}`, i);
        expect([await newer('US.1'), await newer('US.59'), await newer('US.60')]).toEqual(['US.60', 'US.60', null]);
        await notice({ type: 'user_changed_number', user_id: 'US.x', previous_user_id: 'US.x' });
        expect(await newer('US.x')).toBeNull();
      });

      it('uses the newest id also when a chat with the one between waits for its own notice', async () => {
        const till = await add();
        const id = await chatOf(await write({ id: ID }, 'Hidden', ago(HOUR)));
        const here = await chatOf(await write({ id: ID, number: ANN }, 'Hello', ago(HOUR), till));
        await write({ id: NEXT_ID }, 'Hidden again', ago(HOUR));
        await notice({ ...next, wa_id: '15550003009' }, { from: NEW }, till);
        await notice({ ...changed, wa_id: NEW });
        for (const chat of [id, here]) {
          await send(chat, 'Hi').catch(() => undefined);
          expect(posted.map((p) => p.body.to)).not.toContain(`+${NEW}`);
        }
      });

      it('but while hidden numbers are switched off, somebody we do not know is a customer as before', async () => {
        env.HIDDEN_NUMBERS_ENABLED = false;
        await notice(changed);
        const id = await chatOf(await write(BOTH, 'From before', ago(HOUR)));
        expect((await see(id)).contact.waId).toBe(ANN);
      });

      it.each([['one after the other', false], ['at the same time', true]])('knows only the first id, and the second notice comes first: %s', async (_, atOnce) => {
        const id = await chatOf(await write({ id: ID }, 'Hidden'));
        const second = () => notice({ ...next, wa_id: '15550003009' }, { from: NEW });
        const first = () => notice({ ...changed, wa_id: NEW });
        if (atOnce) await Promise.all([second(), first()]);
        else await second().then(first);
        await send(id, 'Hi');
        const { to, recipient } = posted.at(-1)!.body;
        expect(to ?? recipient).not.toBe(NEW);
        expect((await conversations())[0]).toMatchObject({ id, customerUserId: LAST_ID });
        expect(await conversations()).toHaveLength(1);
      });

      it.each([['says the new number', { wa_id: NEW }], ['does not', {}]])('nobody we know: no chat under the number that is over, when it %s', async (_, more) => {
        await notice({ ...changed, ...more });
        expect(await conversations()).toEqual([]);
      });

      it('and the same notice still changes the old chat on that other number', async () => {
        const second = await add();
        const old = await chatOf(await write({ number: ANN }, 'Hello', ago(HOUR), second));
        await write({ id: NEXT_ID }, 'Hidden', new Date(), second);
        await notice(changed);
        await notice(changed, { from: ANN }, second);
        const left = (await conversations(second)).filter((c) => c.contact.waId === ANN);
        expect(left).toEqual([]);
        expect(await conversations(second)).toHaveLength(1);
        await send(old, 'Hi');
        expect(posted.at(-1)!.body.to).toBeUndefined();
      });

      it('uses the newest id where they never wrote with the one between', async () => {
        const till = await add();
        await write({ id: NEXT_ID }, 'Hidden', new Date(), till);
        await notice(next, {}, till);
        const id = await chatOf(await write(BOTH, 'Hello'));
        await notice({ ...changed, wa_id: NEW });
        const [chat] = await conversations();
        expect(chat).toMatchObject({ id, customerUserId: LAST_ID });
        await send(id, 'Hello again');
        expect(posted.at(-1)!.body).toMatchObject({ recipient: LAST_ID });
        expect(posted.at(-1)!.body.to).toBeUndefined();
      });
    });

    it('hidden from us: nothing goes to the old one any more', async () => {
      const asked = await write(BOTH, 'Hello');
      const id = await chatOf(asked);
      meta.broken = { path: '/messages', status: 429 };
      const failed = await send(id, 'Hi');
      meta.broken = null;
      await notice(changed);
      expect(await see(id)).toMatchObject({ contact: { waId: '', hidden: { tail: '0002' } } });
      expect(await kinds(id)).toEqual(['NUMBER_HIDDEN']);
      await api.retry(owner, id, failed.id);
      await api.react(owner, id, asked, { emoji: '👍' });
      await send(id, 'New one');
      expect(posted.map((p) => [p.body.to, p.body.recipient])).toEqual([[undefined, NEXT_ID], [undefined, NEXT_ID], [undefined, NEXT_ID]]);
      expect(JSON.stringify(await db.contact.findMany())).not.toContain(ANN);
    });

    it('also not a message that was waiting to be sent when the notice came', async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      meta.onRequest = async (call) => {
        if (!call.endsWith('/media')) return;
        meta.onRequest = null;
        await notice(changed); // while the file is on its way to Meta
      };
      await api.sendMedia(owner, id, { buffer: PNG, mimetype: 'image/png', originalname: 'a.png', size: PNG.length } as never, { clientId: `c${++serial}` } as never);
      expect(posted.map((p) => [p.body.type, p.body.to, p.body.recipient])).toEqual([['image', undefined, NEXT_ID]]);
    });

    it('told to us: the chat has the new one', async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      await notice({ ...changed, wa_id: NEW });
      expect((await see(id)).contact).toMatchObject({ waId: NEW, hidden: null });
      expect(await kinds(id)).toEqual(['NUMBER_CHANGED']);
      await send(id, 'Hi');
      expect(posted[0]!.body).toMatchObject({ to: `+${NEW}` });
      expect(await chatOf(await write({ number: NEW, id: NEXT_ID }, 'Hello'))).toBe(id);
    });

    it('is one line, also when the notice comes twice, and known without a chat it changes nothing', async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      await notice(changed);
      await notice(changed);
      expect(await kinds(id)).toEqual(['NUMBER_HIDDEN']);
      await notice({ type: 'user_changed_user_id', user_id: 'US.6', previous_user_id: 'US.5' }, {});
      expect(await conversations()).toHaveLength(1);
      expect(await texts(id)).toEqual(['Hello']);
    });

    it("counts only from Meta itself, for this number's own account", async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      await notice(changed, { from: ANN }, desk, 'another');
      expect((await see(id)).contact.waId).toBe(ANN);
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { provider: 'THREESIXTYDIALOG' } });
      await notice(changed, { from: ANN }, { ...desk, provider: 'THREESIXTYDIALOG' });
      expect((await see(id)).contact.waId).toBe(ANN);
      expect(await db.chatEvent.count()).toBe(0);
    });

    it('a new customer with the old number gets a chat of their own', async () => {
      const id = await chatOf(await write(BOTH, 'Hello'));
      await notice(changed);
      const theirs = await chatOf(await write({ number: ANN, id: 'US.8' }, 'I have this number now'));
      expect(theirs).not.toBe(id);
      expect((await see(id)).contact.waId).toBe('');
      await send(id, 'For Ann');
      expect(posted[0]!.body).toMatchObject({ recipient: NEXT_ID });
    });

    // Numbers are given out again. Whoever is under the old or the new one can be somebody else.
    describe('never brings two people together', () => {
      const told = { ...changed, wa_id: NEW };
      const all = () => db.conversation.findMany({ orderBy: { createdAt: 'asc' }, include: { contact: true } });

      it('when somebody had the old number before', async () => {
        const second = await add();
        const strangers = await chatOf(await write({ number: ANN }, 'Before ids', ago(9 * DAY)));
        await write({ number: ANN, id: 'US.8' }, 'Somebody else', ago(8 * DAY), second);
        const anns = await chatOf(await write(HIDDEN, 'Hidden', ago(HOUR)));
        await notice(changed);
        expect((await conversations()).map((c) => c.id)).toEqual([strangers, anns]);
        expect(await texts(strangers)).toEqual(['Before ids']);
        expect((await conversations(second))[0]).toMatchObject({ customerUserId: 'US.8', contact: { waId: ANN } });
        expect((await see(anns)).contact).toMatchObject({ waId: '', hidden: { tail: '0002' } });
      });

      it('when somebody had the old number before, in the same contact: only their own chat goes on', async () => {
        const second = await add();
        const strangers = await chatOf(await write({ number: ANN, id: 'US.8' }, 'Somebody else', ago(8 * DAY), second));
        const anns = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
        await notice(told);
        expect((await see(anns)).contact).toMatchObject({ waId: NEW, profileName: 'Ann Lee' });
        expect(await kinds(strangers)).toEqual([]);
        await db.conversation.update({ where: { id: strangers }, data: { customerWroteAt: ago(HOUR) } });
        await send(strangers, 'Not for Ann');
        await send(anns, 'For Ann');
        expect(posted.map((p) => p.body.to)).toEqual([`+${ANN}`, `+${NEW}`]);
      });

      it.each(['with a number', 'hidden'])('when somebody had the new number before, also when the customer writes later (%s)', async (how) => {
        const strangers = await chatOf(await write({ number: NEW }, 'Long ago', ago(300 * DAY)));
        const anns = await chatOf(await write(how === 'hidden' ? HIDDEN : BOTH, 'Hello', ago(HOUR)));
        await notice(told);
        await write({ id: NEXT_ID }, 'Hidden');
        await write({ number: NEW, id: NEXT_ID }, 'My new number');
        expect((await conversations()).map((c) => c.id)).toEqual([strangers, anns]);
        expect(await texts(anns)).toEqual(['Hello', 'Hidden', 'My new number']);
        expect(await kinds(strangers)).toEqual([]);
        await send(anns, 'For Ann');
        expect(posted[0]!.body).toMatchObject({ recipient: NEXT_ID });
        expect(posted[0]!.body.to).toBeUndefined();
      });

      // Today a message goes to the chat of its number, also when that number changed hands.
      it('when the customer wrote in the chat of whoever had the new number, before the notice', async () => {
        const strangers = await chatOf(await write({ number: NEW, id: 'US.8' }, 'Somebody else', ago(8 * DAY)));
        const anns = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
        await write({ number: NEW, id: NEXT_ID }, 'From the new one', ago(MINUTE));
        await notice(told);
        expect((await conversations()).map((c) => c.id)).toEqual([strangers, anns]);
        expect(await texts(anns)).toEqual(['Hello']);
        expect((await see(anns)).contact.waId).toBe('');
      });

      it('on another number of ours', async () => {
        const second = await add();
        const strangers = await chatOf(await write({ number: NEW, id: 'US.8' }, 'Somebody else', ago(8 * DAY), second));
        await write(BOTH, 'Hello', ago(HOUR));
        await notice(told);
        expect(await chatOf(await write({ id: NEXT_ID }, 'Hidden, on the other one', new Date(), second))).not.toBe(strangers);
        expect(await texts(strangers)).toEqual(['Somebody else']);
        expect((await db.conversation.findUniqueOrThrow({ where: { id: strangers } })).customerUserId).toBe('US.8');
      });

      it('when we did not know the customer yet', async () => {
        const strangers = await chatOf(await write({ number: NEW }, 'Long ago', ago(300 * DAY)));
        await notice(told, {});
        const anns = await chatOf(await write({ id: NEXT_ID }, 'Hidden', ago(HOUR)));
        await write({ number: NEW, id: NEXT_ID }, 'My number');
        expect(anns).not.toBe(strangers);
        expect(await texts(anns)).toEqual(['Hidden', 'My number']);
        expect(await texts(strangers)).toEqual(['Long ago', expect.any(String)].slice(0, 1));
      });

      it('when somebody went on in the chat of whoever had the number before: it is joined with nothing', async () => {
        const second = await add();
        await write({ number: ANN, id: 'US.8' }, 'Somebody else', ago(9 * DAY), second);
        const old = await chatOf(await write({ number: ANN }, 'Somebody else', ago(8 * DAY)));
        await write(BOTH, 'I have this number now', ago(2 * HOUR), second);
        await write(BOTH, 'Here too', ago(2 * HOUR));
        const anns = await chatOf(await write({ id: NEXT_ID }, 'Hidden', ago(HOUR)));
        await notice(changed);
        expect((await conversations()).map((c) => c.id)).toEqual([old, anns]);
        expect(await texts(anns)).toEqual(['Hidden']);
        expect((await see(old)).contact.waId).toBe('');
      });

      it('nor when that shows only on another number of ours', async () => {
        const second = await add();
        await write({ number: ANN, id: 'US.8' }, 'Somebody else', ago(9 * DAY), second);
        const old = await chatOf(await write({ number: ANN }, 'Somebody else', ago(8 * DAY)));
        await write(BOTH, 'I have this number now', ago(2 * HOUR));
        const anns = await chatOf(await write({ id: NEXT_ID }, 'Hidden', ago(HOUR)));
        await notice(changed);
        expect((await conversations()).map((c) => c.id)).toEqual([old, anns]);
        expect(await texts(anns)).toEqual(['Hidden']);
      });

      it('when Meta does not say the new number, and the customer writes from it later', async () => {
        const strangers = await chatOf(await write({ number: NEW }, 'Long ago', ago(300 * DAY)));
        const anns = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
        await notice({ type: 'user_changed_user_id', user_id: NEXT_ID, previous_user_id: ID }, {});
        await write({ number: NEW, id: NEXT_ID }, 'My new number');
        expect((await conversations()).map((c) => c.id)).toEqual([strangers, anns]);
        expect(await texts(strangers)).toEqual(['Long ago']);
      });

      it('when Meta does not say the id from before, and the number is known with one', async () => {
        const second = await add();
        const chat = await chatOf(await write({ number: ANN }, 'Before ids', ago(9 * DAY)));
        await write({ number: ANN, id: 'US.8' }, 'With id', ago(DAY), second);
        await notice({ type: 'user_changed_number', user_id: NEXT_ID, wa_id: NEW });
        expect(await all()).toMatchObject([{ id: chat, customerUserId: null, contact: { waId: ANN } }, { customerUserId: 'US.8', contact: { waId: ANN } }]);
        expect(await db.chatEvent.count()).toBe(0);
      });

      it('when the notice comes again after somebody else got the old number', async () => {
        const anns = await chatOf(await write({ number: ANN }, 'Hello', ago(HOUR)));
        const again = { type: 'user_changed_number', user_id: NEXT_ID };
        await notice(again);
        const next = await chatOf(await write({ number: ANN }, 'I have this number now'));
        await notice(again);
        expect(next).not.toBe(anns);
        expect((await see(next)).contact.waId).toBe(ANN);
        expect(await kinds(next)).toEqual([]);
      });

      it('when two chats waited for each other and one of them turns out to be under the new number', async () => {
        const older = await chatOf(await write({ number: ANN }, 'Older', ago(HOUR)));
        const anns = await chatOf(await write(HIDDEN, 'Hidden', ago(MINUTE)));
        await give(older, sam);
        await give(anns, alex);
        await prove();
        expect(await kinds(anns)).toEqual(['SECOND_CHAT']);
        await notice({ ...changed, wa_id: ANN }, { from: NEW });
        await give(anns, sam);
        expect((await conversations()).map((c) => c.id)).toEqual([older, anns]);
        expect(await kinds(older)).toEqual([]);
      });
    });

    it('on all numbers of ours, each with its own notice', async () => {
      const second = await add();
      const [older, newer] = await two();
      const elsewhere = await chatOf(await write({ number: ANN, id: ID }, 'Elsewhere', ago(HOUR), second));
      await notice(changed, { from: ANN }, second);
      await notice(changed);
      await notice(changed);
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
      expect(newer).not.toBe(older);
      for (const id of [older, elsewhere]) {
        expect((await see(id)).contact).toMatchObject({ waId: '', hidden: { tail: '0002' } });
        await send(id, 'Hi');
      }
      expect(posted.map((p) => [p.body.to, p.body.recipient])).toEqual([[undefined, NEXT_ID], [undefined, NEXT_ID]]);
      expect(await db.conversation.count()).toBe(2);
    });

    it('a late tick does not bring the old number back while two chats wait', async () => {
      const older = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
      await send(older, 'Hi');
      const newer = await chatOf(await write({ id: NEXT_ID }, 'New phone', ago(MINUTE)));
      await give(older, sam);
      await give(newer, alex);
      await notice(changed);
      expect((await see(older)).contact.hidden).toMatchObject({ tail: '', waits: true });
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect((await see(older)).contact.waId).toBe('');
      posted = [];
      await send(older, 'Not to the old number');
      expect(posted).toEqual([]);
    });

    it('nor when we never saw the old id, and the notice did not say it', async () => {
      const older = await chatOf(await write({ number: ANN }, 'Hello', ago(HOUR)));
      await send(older, 'Hi');
      const newer = await chatOf(await write({ id: NEXT_ID }, 'New phone', ago(MINUTE)));
      await give(older, sam);
      await give(newer, alex);
      await notice({ type: 'user_changed_number', user_id: NEXT_ID });
      expect((await see(older)).contact.hidden).toMatchObject({ tail: '', waits: true });
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect(await conversations()).toMatchObject([{ id: older, customerUserId: null }, { id: newer }]);
      expect((await see(older)).contact.waId).toBe('');
    });

    it('nor the old id, when the chat has the new number already', async () => {
      const older = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
      await send(older, 'Hi');
      const newer = await chatOf(await write({ id: NEXT_ID }, 'New phone', ago(MINUTE)));
      await give(older, sam);
      await give(newer, alex);
      await notice({ ...changed, wa_id: NEW });
      const ids = async () => (await conversations()).map((c) => [c.id, c.customerUserId]);
      expect(await ids()).toEqual([[older, null], [newer, NEXT_ID]]);
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect(await ids()).toEqual([[older, null], [newer, NEXT_ID]]);
    });

    it('a message, a contact card and an old copy from before the change come to the same chat, and bring nothing back', async () => {
      const id = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
      await send(id, 'Your number?', owner, { asksForNumber: true }).catch(() => undefined);
      await db.conversation.update({ where: { id }, data: { numberAskedAt: new Date() } });
      await notice(changed);
      expect(await chatOf(await write(BOTH, 'Late', ago(MINUTE)))).toBe(id);
      await on(event(HIDDEN, { type: 'contacts', contacts: [{ origin: 'contact_request', name: { formatted_name: 'Ann' }, phones: [{ wa_id: ANN }] }] }));
      const copy = { waMessageId: 'old1', direction: 'INBOUND', type: 'TEXT', text: 'Copy', status: 'DELIVERED', timestamp: ago(2 * DAY) } as never;
      await new ImportedChatsService(db as never, chats).store(desk, [{ waId: ANN, userId: ID, messages: [copy] }], { settledAt: new Date(), from: null } as never);
      expect((await conversations()).map((c) => [c.id, c.customerUserId])).toEqual([[id, NEXT_ID]]);
      expect((await see(id)).contact.waId).toBe('');
      expect(await texts(id)).toEqual(expect.arrayContaining(['Copy', 'Hello', 'Late']));
    });

    it.each([['on', true], ['off', false]])('an old copy from the phone, of somebody we did not know when the notice came, switched %s', async (_, isOn) => {
      env.HIDDEN_NUMBERS_ENABLED = isOn;
      await notice(changed);
      const copy = { waMessageId: 'old1', direction: 'INBOUND', type: 'TEXT', text: 'Copy', status: 'DELIVERED', timestamp: ago(2 * DAY) } as never;
      await new ImportedChatsService(db as never, chats).store(desk, [{ waId: ANN, userId: ID, messages: [copy] }], { settledAt: new Date(), from: null } as never);
      const [chat] = await conversations();
      expect((await see(chat!.id)).contact.waId).toBe(isOn ? '' : ANN);
      expect(chat!.customerUserId).toBe(isOn ? NEXT_ID : ID);
    });

    it('joins the chat that their first message with the new id has opened', async () => {
      const older = await chatOf(await write(BOTH, 'Hello', ago(HOUR)));
      const newer = await chatOf(await write({ id: NEXT_ID }, 'New phone', ago(MINUTE)));
      expect(newer).not.toBe(older);
      await notice(changed);
      expect(await texts(older)).toEqual(['Hello', 'New phone']);
      expect(await kinds(older)).toEqual(expect.arrayContaining(['NUMBER_HIDDEN', 'JOINED']));
      await send(older, 'Hi');
      expect(posted[0]!.body).toMatchObject({ recipient: NEXT_ID });
      expect(await conversations()).toHaveLength(1);
    });
  });

  describe('two chats of one person', () => {
    it('stay two without a proof, whatever a customer types', async () => {
      const [older, newer] = await two();
      await write(HIDDEN, `My number is +${ANN}`);
      await on(event(HIDDEN, { type: 'contacts', contacts: [{ name: { formatted_name: 'Ann' }, phones: [{ phone: `+${ANN}`, wa_id: ANN }] }] }));
      expect((await conversations()).map((c) => c.id)).toEqual([older, newer]);
      expect(await kinds(newer)).toEqual([]);
    });

    it('become one with number and id in one event: the older stays, with everything', async () => {
      const [older, newer] = await two();
      const label = await db.label.create({ data: { organizationId: owner.organizationId, name: 'VIP' } });
      const both = await db.label.create({ data: { organizationId: owner.organizationId, name: 'Both' } });
      await db.conversationLabel.createMany({ data: [{ conversationId: newer, labelId: label.id }, { conversationId: newer, labelId: both.id }, { conversationId: older, labelId: both.id }] });
      await db.conversationNote.create({ data: { organizationId: owner.organizationId, conversationId: newer, authorId: owner.userId, text: 'Called' } });
      const quoted = await write(HIDDEN, 'And this?', ago(HOUR));
      await api.react(owner, newer, quoted, { emoji: '👍' });
      await db.membership.updateMany({ where: { userId: owner.userId }, data: { waitingEmailChats: [newer] } });
      const before = (await conversations()).map((c) => c.unreadCount);

      await prove();
      const [chat, ...others] = await conversations();
      expect(others).toEqual([]);
      expect(chat!.id).toBe(older);
      expect(await texts(older)).toEqual(['From my number', 'Hidden now', 'And this?', 'It is me']);
      expect((await db.conversationLabel.findMany({ where: { conversationId: older } })).map((l) => l.labelId).sort()).toEqual([both.id, label.id].sort());
      expect(await db.conversationNote.count({ where: { conversationId: older } })).toBe(1);
      const dto = await see(older);
      expect(dto).toMatchObject({ contact: { waId: ANN, hidden: null, username: 'ann.lee' }, unreadCount: before[0]! + before[1]! + 1, lastMessagePreview: 'It is me' });
      expect(Date.now() - dto.waitingSince!.getTime()).toBeGreaterThan(2.9 * HOUR);
      expect((await db.membership.findFirstOrThrow({ where: { userId: owner.userId } })).waitingEmailChats).toEqual([older]);
      expect((await db.message.findUniqueOrThrow({ where: { id: quoted } })).ownReaction).toBe('👍');
      expect(await kinds(older)).toEqual(['JOINED']);
      expect(await db.contact.count({ where: { organizationId: owner.organizationId } })).toBe(1);
      expect(realtime.emitChatsJoined).toHaveBeenCalledWith(owner.organizationId, expect.objectContaining({ kept: older, gone: newer }));

      // Old links, quotes, ticks and reactions go on.
      expect((await see(newer)).id).toBe(older);
      expect(await send(newer, 'Typed in the old one')).toMatchObject({ conversationId: older, status: 'SENT' });
      const reply = await send(older, 'Yes', owner, { replyTo: quoted });
      expect(reply.quote!.message!.id).toBe(quoted);
      expect(posted.at(-1)!.body).toMatchObject({ to: `+${ANN}` });
      await on(event(HIDDEN, { type: 'reaction', reaction: { message_id: posted.at(-1)!.id, emoji: '❤️' } }));
      expect((await db.message.findUniqueOrThrow({ where: { id: reply.id } })).customerReaction).toBe('❤️');
      expect((await see(older)).waitingSince).toBeNull();
      expect(await chatOf(await write(HIDDEN, 'Later'))).toBe(older);
      expect(await chatOf(await write({ number: ANN }, 'Later'))).toBe(older);
    });

    it('become one by the answer to our request', async () => {
      const [older, newer] = await two();
      await send(newer, 'Your number?', owner, { asksForNumber: true });
      await on(event(HIDDEN, { type: 'contacts', contacts: [{ origin: 'contact_request', name: { formatted_name: 'Ann' }, phones: [{ wa_id: ANN }] }] }));
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
      expect(await kinds(older)).toEqual(['JOINED']);
      // The answer itself is told as a message of the chat that stays.
      expect(realtime.emitMessageCreated.mock.calls.at(-1)![2]).toMatchObject({ conversationId: older, message: { conversationId: older } });
    });

    it('become one by a tick that names both', async () => {
      const [older, newer] = await two();
      await send(newer, 'Hi');
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
      expect((await db.message.findFirstOrThrow({ where: { waMessageId: posted[0]!.id } })).status).toBe('READ');
    });

    it('a tick for a number that the chat no longer has gives it no id', async () => {
      const id = await chatOf(await write({ number: ANN }, 'Before ids'));
      await send(id, 'Hi');
      await db.contact.updateMany({ data: { waId: NEW } });
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect((await conversations()).map((c) => [c.id, c.customerUserId, c.contact.waId])).toEqual([[id, null, NEW]]);
    });

    describe('in the moment when somebody sends', () => {
      /** The chat is found, then the two are joined, and only then the message is stored. */
      const joinFirst = () => {
        const real = chats.recordOutboundPlaceholder.bind(chats);
        return jest.spyOn(chats, 'recordOutboundPlaceholder').mockImplementationOnce(async (message) => {
          await prove();
          return real(message);
        });
      };

      it('sends nothing and says why, and the same request again goes to the joined chat, once', async () => {
        const [older, newer] = await two();
        const spy = joinFirst();
        const again = { clientId: 'page1' };
        await expect(send(newer, 'Hi', owner, again)).rejects.toMatchObject({ status: 409, response: { code: 'CHAT_JOINED' } }); // the app acts on the code
        spy.mockRestore();
        expect(posted).toEqual([]);
        for (let i = 0; i < 2; i++) expect(await send(newer, 'Hi', owner, again)).toMatchObject({ conversationId: older, status: 'SENT' });
        expect(posted).toHaveLength(1);
      });

      it('also when the two are joined while the chat is looked for', async () => {
        const [older, newer] = await two();
        const real = chats.loadAccessible.bind(chats);
        const spy = jest.spyOn(chats, 'loadAccessible').mockImplementationOnce(async (user, id) => {
          await prove();
          return real(user, id);
        });
        expect(await send(newer, 'Hi')).toMatchObject({ conversationId: older, status: 'SENT' });
        spy.mockRestore();
      });

      it('and while the message is looked for that it answers', async () => {
        const [older, newer] = await two();
        const asked = (await db.message.findFirstOrThrow({ where: { conversationId: newer } })).id;
        const real = chats.quotableId.bind(chats);
        const spy = jest.spyOn(chats, 'quotableId').mockImplementationOnce(async (...a) => {
          await prove();
          return real(...a);
        });
        await expect(send(newer, 'Hi', owner, { replyTo: asked })).rejects.toMatchObject({ response: { code: 'CHAT_JOINED' } });
        spy.mockRestore();
        expect(await send(newer, 'Hi', owner, { replyTo: asked })).toMatchObject({ conversationId: older, quote: { message: { id: asked } } });
        expect(posted).toHaveLength(1);
      });

      it('and after WhatsApp took the message: that is no failure', async () => {
        const [older, newer] = await two();
        const real = chats.publish.bind(chats);
        const spy = jest.spyOn(chats, 'publish').mockImplementationOnce(async (...a) => {
          await prove();
          return real(...a);
        });
        expect(await send(newer, 'Hi')).toMatchObject({ status: 'SENT' });
        spy.mockRestore();
        expect(await texts(older)).toContain('Hi');
      });

      it('and nothing leaves when a colleague has the chat now', async () => {
        const [older, newer] = await two();
        for (const user of [sam, alex]) await staff(user);
        await deal(older, alex);
        await deal(newer, sam);
        const spy = joinFirst();
        await db.conversationAssignment.delete({ where: { conversationId: newer } });
        const again = { clientId: 'page1' };
        await expect(send(newer, 'Hi', sam, again)).rejects.toMatchObject({ response: { code: 'CHAT_JOINED' } });
        spy.mockRestore();
        await expect(send(newer, 'Hi', sam, again)).rejects.toMatchObject({ status: 403 });
        expect(posted).toEqual([]);
      });
    });

    it('do not lose the person who waits in the other one when we answered this one', async () => {
      const [older, newer] = await two();
      await send(newer, 'Hi'); // the older still waits
      await prove();
      const { waitingSince } = await see(older);
      expect(Date.now() - waitingSince!.getTime()).toBeGreaterThan(2.9 * HOUR);
    });

    it('nor the other way round', async () => {
      const [older, newer] = await two();
      await send(older, 'Hi');
      const { waitingSince } = await see(newer);
      await prove();
      expect((await see(older)).waitingSince).toEqual(waitingSince);
    });

    // A tick brings no message, so nothing works the waiting out anew afterwards.
    it('nor when a tick joins them', async () => {
      const [older, newer] = await two();
      await send(older, 'Hi');
      await send(newer, 'Hi');
      const tick = posted[1]!.id;
      await write(HIDDEN, 'Are you there?', new Date(Date.now() + 1000));
      const { waitingSince } = await see(newer);
      expect(waitingSince).not.toBeNull();
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: tick, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      expect(await conversations()).toHaveLength(1);
      expect((await see(older)).waitingSince).toEqual(waitingSince);
    });

    it('have the time to reply of the one that was written to last', async () => {
      const [older, newer] = await two();
      await db.conversation.update({ where: { id: older }, data: { customerWroteAt: ago(3 * DAY) } });
      // Joined by a tick, because another message would start the 24 hours again.
      await send(newer, 'Hi');
      await on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: posted[0]!.id, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      const { canReply, canReplyUntil } = await see(older);
      expect(canReply).toBe(true);
      expect(canReplyUntil!.getTime()).toBeGreaterThan(Date.now() + 21 * HOUR);
    });

    describe('who has them', () => {
      const holder = async (id: string) => (await db.conversationAssignment.findUnique({ where: { conversationId: id } }))?.userId ?? null;
      const waits = async (older: string, newer: string) => {
        expect(await conversations()).toHaveLength(2);
        for (const id of [older, newer]) expect((await kinds(id)).filter((k) => !k.startsWith('REMINDER'))).toEqual(['SECOND_CHAT']);
        expect(realtime.emitChatsJoined).not.toHaveBeenCalled();
      };

      it('the same person: joined', async () => {
        const [older, newer] = await two();
        await give(older, sam);
        await give(newer, sam);
        await prove();
        expect(await conversations()).toHaveLength(1);
        expect(await holder(older)).toBe(sam.userId);
      });

      it.each(['older', 'newer'] as const)('nobody and somebody who works on this number: joined, they have it (%s)', async (which) => {
        const [older, newer] = await two();
        await staff(sam);
        await give(which === 'older' ? older : newer, sam);
        await prove();
        expect(await conversations()).toHaveLength(1);
        expect(await holder(older)).toBe(sam.userId);
      });

      it.each(['older', 'newer'] as const)('nobody and an agent who does not work on this number: waits (%s)', async (which) => {
        const [older, newer] = await two();
        await staff(alex);
        await give(which === 'older' ? older : newer, sam);
        await prove();
        await waits(older, newer);
        // Each sees the line only in their own chat, and nothing about the other one.
        const [mine, theirs] = which === 'older' ? [older, newer] : [newer, older];
        expect(await kinds(mine, sam)).toEqual(['SECOND_CHAT']);
        await expect(chats.events(sam, theirs)).rejects.toThrow('No access');
        const line = (await chats.events(sam, mine))[0]!;
        expect(Object.keys(line).sort()).toEqual(['at', 'id', 'kind']);
      });

      it('somebody who left the team counts as nobody', async () => {
        const [older, newer] = await two();
        await staff(alex);
        await give(older, sam);
        await give(newer, alex);
        await db.membership.delete({ where: { id: sam.membershipId } });
        await prove();
        expect(await conversations()).toHaveLength(1);
        expect(await holder(older)).toBe(alex.userId);
      });

      it('two people: waits, once, until somebody gives both to one', async () => {
        const [older, newer] = await two();
        await staff(sam);
        await staff(alex);
        await give(older, sam);
        await give(newer, alex);
        await prove();
        await prove('Again');
        await waits(older, newer);
        expect((await see(newer)).contact.hidden!.waits).toBe(true); // asking for the number would change nothing
        expect(await chatOf(await write({ ...HIDDEN, number: ANN }, 'And again'))).toBe(newer);

        realtime.emitConversationAssigned.mockClear();
        const answer = await give(newer, sam);
        expect(answer.id).toBe(newer); // what the giver looked at
        expect(await conversations()).toHaveLength(1);
        expect(await holder(older)).toBe(sam.userId);
        expect(await kinds(older)).toEqual(['JOINED']);
        expect(realtime.emitConversationAssigned.mock.calls[0]![2].conversation.id).toBe(older);
        const { viewers } = realtime.emitChatsJoined.mock.calls[0]![1];
        expect(viewers.sort()).toEqual([owner.userId, sam.userId].sort());
      });

      it('also when one of them is given to nobody', async () => {
        const [older, newer] = await two();
        await staff(sam);
        await staff(alex);
        await give(older, sam);
        await give(newer, alex);
        await prove();
        await give(newer, null);
        expect(await conversations()).toHaveLength(1);
        expect(await holder(older)).toBe(sam.userId);
      });

      describe('two people, the second one only by the app', () => {
        let older: string;
        let newer: string;
        beforeEach(async () => {
          [older, newer] = await two();
          await staff(sam);
          await staff(alex);
          await give(older, sam);
          await deal(newer, alex);
        });

        it('joined, the first keeps it, and the other one is told', async () => {
          await prove();
          expect(await conversations()).toHaveLength(1);
          expect(await holder(older)).toBe(sam.userId);
          expect(realtime.emitChatsJoined.mock.calls[0]![1].viewers).toContain(alex.userId);
          await expect(see(older, alex)).rejects.toThrow('No access');
          await expect(send(newer, 'Hi', alex)).rejects.toThrow('No access'); // nothing goes out from the old box
          expect(posted).toHaveLength(0);
        });

        it.each<[string, () => Promise<unknown>]>([
          ['a message', () => send(newer, 'Hi', alex)],
          ['a message that failed', async () => { meta.broken = { path: '/messages', status: 429 }; await send(newer, 'Hi', alex); meta.broken = null; }],
          ['a note', () => db.conversationNote.create({ data: { organizationId: owner.organizationId, conversationId: newer, authorId: alex.userId, text: 'x' } })],
          ['a reaction', async () => api.react(alex, newer, (await db.message.findFirstOrThrow({ where: { conversationId: newer } })).id, { emoji: '👍' })],
          ['a reaction taken back', async () => {
            const { id } = await db.message.findFirstOrThrow({ where: { conversationId: newer } });
            await api.react(alex, newer, id, { emoji: '👍' });
            await api.react(alex, newer, id, { emoji: null });
          }],
          ['a label', async () => {
            const label = await db.label.create({ data: { organizationId: owner.organizationId, name: 'x' } });
            await db.conversationLabel.create({ data: { conversationId: newer, labelId: label.id } });
          }],
          ['resolving', () => chats.updateStatus(alex, newer, 'RESOLVED')],
          ['setting a reminder', () => reminders.set(alex, newer, { at: new Date(Date.now() + DAY) })],
          ['a reminder that ended because the customer wrote', async () => {
            await reminders.set(alex, newer, { at: new Date(Date.now() + DAY) });
            await write(HIDDEN, 'One more thing');
            expect(await db.reminder.count()).toBe(0);
          }],
          ['a reminder that came back and was seen', async () => {
            await reminders.set(alex, newer, { at: new Date(Date.now() + DAY) });
            await db.reminder.updateMany({ data: { at: ago(MINUTE) } });
            await reminders.sweep();
            await chats.markRead(alex, newer);
            expect(await db.reminder.count()).toBe(0);
          }],
          ['marking as unread', () => db.unreadMark.create({ data: { conversationId: newer, userId: alex.userId } })],
          ['somebody giving it to the same person', () => give(newer, alex)],
          ['somebody giving it who has deleted their account since', async () => {
            const admin = await member(owner.organizationId, 'Ada', Role.ADMIN);
            await give(newer, alex, admin);
            await db.user.delete({ where: { id: admin.userId } });
          }],
          ['the first one no longer working on this number', () => db.numberAssignment.deleteMany({ where: { userId: sam.userId } })],
        ])('waits after %s', async (_, work) => {
          await work();
          await prove();
          await waits(older, newer);
        });

        it('waits when the older one was given out by the app and the newer by a person', async () => {
          await deal(older, sam);
          await give(newer, alex);
          await prove();
          await waits(older, newer);
        });
      });
    });

    describe('with reminders', () => {
      let older: string;
      let newer: string;
      let tick: string;
      const inFuture = (ms: number) => new Date(Date.now() + ms);
      const stored = (conversationId: string) => db.reminder.findUnique({ where: { conversationId } });
      const all = () => db.reminder.findMany();
      const comes = (conversationId: string, more: Partial<Prisma.ReminderUncheckedUpdateInput> = {}) =>
        db.reminder.update({ where: { conversationId }, data: { at: ago(HOUR), setAt: ago(DAY), returnedAt: ago(HOUR), ...more } });
      /** Joined without a message, so that only the joining itself can end a reminder. */
      const joinByTick = () =>
        on({ contacts: [{ wa_id: ANN, user_id: ID }], statuses: [{ id: tick, status: 'read', timestamp: unix(new Date()), recipient_user_id: ID }] });
      /** Both with Sam, or the newer one with Alex, by the app. */
      const withSam = async (newerToo = true) => {
        await give(older, sam);
        if (newerToo) await give(newer, sam);
        else await deal(newer, alex);
      };

      beforeEach(async () => {
        await staff(sam);
        await staff(alex);
        [older, newer] = await two();
        // Not from here, so that nobody has done anything in the newer chat.
        tick = `w${++serial}`;
        await db.message.create({
          data: {
            organizationId: owner.organizationId, conversationId: newer, waMessageId: tick, direction: 'OUTBOUND', type: 'TEXT', text: 'Welcome',
            status: 'SENT', isAutomatic: true, clientId: WELCOME, createdAt: ago(HOUR),
          },
        });
      });

      it.each(['older', 'newer'] as const)('of one person in both: the one that comes first stays, with all its times (%s)', async (which) => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(which === 'older' ? HOUR : DAY) });
        await reminders.set(sam, newer, { at: inFuture(which === 'older' ? DAY : HOUR) });
        const first = await stored(which === 'older' ? older : newer);
        await joinByTick();
        expect(await conversations()).toHaveLength(1);
        expect(await all()).toEqual([{ ...first, conversationId: older }]);
        expect((await see(older)).reminder).toMatchObject({ userId: sam.userId, at: first!.at });
        expect(await kinds(older)).toEqual(['JOINED']);
      });

      it.each(['older', 'newer'] as const)('of one person in only one of them: it stays (%s)', async (which) => {
        await withSam();
        await reminders.set(sam, which === 'older' ? older : newer, { at: inFuture(HOUR) });
        const [only] = await all();
        await joinByTick();
        expect(await all()).toEqual([{ ...only, conversationId: older }]);
      });

      it('one that has come back already wins, and nobody is told twice', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(HOUR) });
        await reminders.set(sam, newer, { at: inFuture(DAY) });
        // Later than the other one, which can only be when a round is late.
        const back = await comes(newer, { at: inFuture(2 * HOUR), toldAt: ago(MINUTE) });
        await joinByTick();
        expect(await all()).toEqual([{ ...back, conversationId: older }]);
        await reminders.sweep();
        expect(realtime.emitAlert).not.toHaveBeenCalled();
        expect(await kinds(older)).toEqual(['JOINED']);
      });

      it('one that is back, but that nobody was told about yet, is told once', async () => {
        await withSam();
        await reminders.set(sam, newer, { at: inFuture(HOUR) });
        await comes(newer);
        await joinByTick();
        await reminders.sweep();
        await reminders.sweep();
        expect(realtime.emitAlert).toHaveBeenCalledTimes(1);
        expect(realtime.emitAlert.mock.calls[0]).toMatchObject([owner.organizationId, sam.userId, { kind: 'REMINDER', conversationId: older }]);
      });

      it('ends when the customer has written since in the other chat, and the chat says why', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await db.reminder.updateMany({ data: { setAt: ago(90 * MINUTE) } });
        const wrote = await write(HIDDEN, 'One more thing', ago(HOUR));
        expect(await stored(older)).not.toBeNull(); // nobody knew yet that it is the same person
        await joinByTick();
        expect(await all()).toEqual([]);
        const [line, joined] = await chats.events(sam, older);
        expect(joined!.kind).toBe('JOINED');
        expect(line).toMatchObject({ kind: 'REMINDER_EARLY', reminder: { userId: sam.userId, userName: 'Sam Reed' } });
        const { createdAt } = await db.message.findUniqueOrThrow({ where: { id: wrote } });
        expect(line!.at.getTime()).toBe(createdAt.getTime() - 1);
      });

      it('but not one that had come back: it stays until they open the chat', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        const back = await comes(older, { toldAt: ago(HOUR) });
        await write(HIDDEN, 'One more thing', ago(MINUTE));
        await joinByTick();
        expect(await all()).toEqual([back]);
        expect(await kinds(older)).toEqual(['JOINED']);
      });

      it('and by the message that proves it: one line, not two', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await reminders.set(sam, newer, { at: inFuture(HOUR) });
        await db.reminder.updateMany({ data: { setAt: ago(MINUTE) } });
        await prove();
        expect(await all()).toEqual([]);
        expect((await kinds(older)).sort()).toEqual(['JOINED', 'REMINDER_EARLY']);
      });

      /** Alex had the newer chat, and the version before gave it to Sam: it knows nothing of reminders. */
      const strayOfAlex = async () => {
        await withSam(false);
        await reminders.set(alex, newer, { at: inFuture(HOUR) });
        await db.conversationAssignment.update({ where: { conversationId: newer }, data: { userId: sam.userId } });
      };

      it('of whoever does not have the chat afterwards ends', async () => {
        await strayOfAlex();
        await joinByTick();
        expect(await conversations()).toHaveLength(1);
        expect(await all()).toEqual([]);
        expect((await see(older, sam)).reminder).toBeNull();
      });

      it('and the one of whoever has it stays, also when the other one came first', async () => {
        await strayOfAlex();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        const own = await stored(older);
        await joinByTick();
        expect(await all()).toEqual([own]);
      });

      it('ends when nobody has the chat afterwards', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await reminders.set(sam, newer, { at: inFuture(HOUR) });
        await db.membership.delete({ where: { id: sam.membershipId } });
        await joinByTick();
        expect((await conversations()).map((c) => c.assignment)).toEqual([null]);
        expect(await all()).toEqual([]);
      });

      it('nothing changes while the two chats wait for a decision', async () => {
        await withSam(false);
        await give(newer, alex);
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await reminders.set(alex, newer, { at: inFuture(HOUR) });
        const before = await db.reminder.findMany({ orderBy: { at: 'asc' } });
        await joinByTick();
        expect(await conversations()).toHaveLength(2);
        expect(await db.reminder.findMany({ orderBy: { at: 'asc' } })).toEqual(before);
      });

      it('nor when the app gave the newer one out and only a reminder was set there, until somebody gives both to one', async () => {
        await withSam(false);
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await reminders.set(alex, newer, { at: inFuture(HOUR) });
        const own = await stored(older);
        await joinByTick();
        expect(await conversations()).toHaveLength(2);
        expect(await all()).toHaveLength(2);
        await give(newer, sam);
        expect(await conversations()).toHaveLength(1);
        expect(await all()).toEqual([own]);
      });

      it('nor when they turn out to be two people', async () => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        await reminders.set(sam, newer, { at: inFuture(HOUR) });
        await db.conversation.update({ where: { id: older }, data: { customerUserId: NEXT_ID } });
        const before = await db.reminder.findMany({ orderBy: { at: 'asc' } });
        await joinByTick();
        expect(await conversations()).toHaveLength(2);
        expect(await db.reminder.findMany({ orderBy: { at: 'asc' } })).toEqual(before);
      });

      it('the lines of both chats stay, in the order of their times', async () => {
        await withSam();
        for (const [id, createdAt] of [[older, ago(5 * HOUR)], [newer, ago(4 * HOUR)]] as const) {
          await reminders.set(sam, id, { at: inFuture(HOUR) });
          await reminders.remove(owner, id);
          await db.conversationEvent.updateMany({ where: { conversationId: id }, data: { createdAt } });
        }
        await joinByTick();
        const lines = await chats.events(sam, older);
        expect(lines.map((l) => l.kind)).toEqual(['REMINDER_REMOVED', 'REMINDER_REMOVED', 'JOINED']);
        expect(lines[1]).toMatchObject({ reminder: { userName: 'Sam Reed', byUserName: 'Olivia Stone' } });
        expect(lines[2]).not.toHaveProperty('reminder');
        await expect(chats.events(alex, older)).rejects.toThrow('No access');
      });

      it('an email about one goes along, so that there is no second one', async () => {
        await withSam();
        await reminders.set(sam, newer, { at: inFuture(HOUR) });
        const { setAt } = await comes(newer, { toldAt: ago(HOUR) });
        const { organizationId } = owner;
        const email = (event: string, userId = sam.userId, sentAt: Date | null = ago(HOUR)) =>
          db.alertEmail.create({ data: { event, userId, organizationId, sentAt } });
        await email(`reminder:${newer}:${setAt.getTime()}`);
        await email(`reminder:${newer}:1`); // both have this one
        await email(`reminder:${older}:1`);
        await email(`reminder:${older}x:2`);
        await email(`waiting:${newer}:1`);
        await joinByTick();
        const events = (await db.alertEmail.findMany()).map((e) => e.event);
        expect(events).toEqual(expect.arrayContaining([
          `reminder:${older}:${setAt.getTime()}`, `reminder:${older}:1`, `reminder:${older}x:2`, `waiting:${newer}:1`,
        ]));
        expect(events).not.toContain(`reminder:${newer}:${setAt.getTime()}`);
        expect((await stored(older))!.setAt).toEqual(setAt);
      });

      it('can be set and removed from a page that still shows the chat that is gone', async () => {
        await withSam();
        await joinByTick();
        expect(await reminders.set(sam, newer, { at: inFuture(HOUR) })).toMatchObject({ id: older, reminder: { userId: sam.userId } });
        expect(await reminders.remove(sam, newer)).toMatchObject({ id: older, reminder: null });
      });

      it.each(['set', 'remove'] as const)('%s at the very moment of the joining: nothing is lost without a word', async (what) => {
        await withSam();
        await reminders.set(sam, older, { at: inFuture(DAY) });
        let late: Promise<unknown> = Promise.resolve();
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${newer} FOR UPDATE`;
          late = (what === 'set' ? reminders.set(sam, newer, { at: inFuture(HOUR) }) : reminders.remove(sam, newer)).catch((err: unknown) => err);
          await new Promise((done) => setTimeout(done, 300));
          await tx.conversation.delete({ where: { id: newer } });
        });
        expect(await late).toMatchObject({ status: 409 });
        expect(await all()).toHaveLength(1);
      });

      it('are safe when a round looks at them while the chats are joined', async () => {
        for (let i = 0; i < 5; i++) {
          await db.conversation.deleteMany();
          await db.contact.deleteMany();
          [older, newer] = await two();
          await withSam();
          await reminders.set(sam, older, { at: inFuture(DAY) });
          await reminders.set(sam, newer, { at: inFuture(HOUR) });
          await db.reminder.updateMany({ data: { at: ago(MINUTE) } });
          await Promise.all([reminders.sweep(), prove()]);
          await reminders.sweep();
          expect(await conversations()).toHaveLength(1);
          expect((await all()).filter((r) => !r.returnedAt)).toEqual([]);
        }
      });
    });

    it('that both had a welcome or an away message: each still says what it is, and no other goes out', async () => {
      const ids = await two();
      const say = (conversationId: string, clientId: string, createdAt: Date) =>
        db.message.create({
          data: { organizationId: owner.organizationId, conversationId, direction: 'OUTBOUND', type: 'TEXT', text: 'x', status: 'SENT', isAutomatic: true, clientId, createdAt },
        });
      for (const id of ids) {
        await say(id, WELCOME, ago(2 * HOUR));
        await say(id, `${AWAY}1`, ago(HOUR));
      }
      await prove();
      const [chat, ...others] = await conversations();
      expect(others).toEqual([]);
      const said = (await chats.listMessages(owner, chat!.id, { limit: 50 } as never)).filter((m) => m.automatic);
      expect(said.map((m) => m.automatic).sort()).toEqual(['AWAY', 'AWAY', 'WELCOME', 'WELCOME']);
      expect(await db.message.count({ where: { conversationId: chat!.id, clientId: WELCOME } })).toBe(1);
      expect(await db.message.count({ where: { conversationId: chat!.id, clientId: `${AWAY}1` } })).toBe(1);
    });

    it('are looked at again when the customer writes, also without a number', async () => {
      const [older, newer] = await two();
      await staff(alex);
      await give(newer, sam);
      await prove();
      expect(await conversations()).toHaveLength(2);
      await staff(sam);
      const last = await write(HIDDEN, 'Are you there?');
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
      expect(await chatOf(last)).toBe(older);
    });

    it('keep what only one of two copies of a message has, and what was deleted stays deleted', async () => {
      const [older, newer] = await two();
      await db.fileCleanup.deleteMany();
      const both = async (waMessageId: string, inOlder: object, inNewer: object) => {
        const base = { organizationId: owner.organizationId, direction: 'INBOUND', type: 'IMAGE', status: 'DELIVERED', waMessageId } as const;
        await db.message.create({ data: { ...base, conversationId: older, importedAt: new Date(), ...inOlder } });
        return (await db.message.create({ data: { ...base, conversationId: newer, ...inNewer } })).id;
      };
      const gone = { type: 'SYSTEM', metadata: { type: 'revoked' } };
      const at = new Date();
      const reacted = await both('m1', { text: 'Old words' }, { mediaUrl: `/media/${newer}_m1.png`, fileName: 'a.png', customerReaction: '❤️', customerReactionAt: at, ownReaction: '👍', ownReactionAt: at, text: 'New words', editedAt: at });
      await db.sentReaction.create({ data: { organizationId: owner.organizationId, messageId: reacted, emoji: '👍', askedById: owner.userId, at } });
      await both('m2', { text: 'Secret', mediaUrl: `/media/${older}_m2.png` }, gone);
      await both('m3', gone, { text: 'Secret', mediaUrl: `/media/${newer}_m3.png` });
      await both('m4', { mediaUrl: `/media/${older}_m4.png`, customerReaction: '👍', customerReactionAt: at }, { customerReactionAt: ago(MINUTE) });
      await prove();
      const rows = await db.message.findMany({ where: { waMessageId: { startsWith: 'm' } }, orderBy: { waMessageId: 'asc' }, include: { sentReactions: true } });
      expect(rows).toMatchObject([
        { conversationId: older, mediaUrl: `/media/${newer}_m1.png`, fileName: 'a.png', customerReaction: '❤️', ownReaction: '👍', text: 'New words', importedAt: null, sentReactions: [{ emoji: '👍' }] },
        { type: 'SYSTEM', text: null, mediaUrl: null },
        { type: 'SYSTEM', text: null, mediaUrl: null },
        { type: 'IMAGE', mediaUrl: `/media/${older}_m4.png`, customerReaction: '👍' },
      ]);
      expect((await db.fileCleanup.findMany()).map((f) => f.conversationId).sort()).toEqual([`${older}_m2.png`, `${newer}_m3.png`].sort());
    });

    // Compared with each other, these would take minutes.
    it('are joined in reasonable time when both are long and were just imported', async () => {
      const [older, newer] = await two();
      await db.$executeRaw`ANALYZE "Message"`;
      await db.$executeRaw`
        INSERT INTO "Message" ("id", "organizationId", "conversationId", "direction", "type", "text", "waMessageId", "clientId", "status", "createdAt", "updatedAt")
        SELECT c || g, ${owner.organizationId}, c, 'INBOUND', 'TEXT', 'Words', c || g, c || g, 'DELIVERED', now() - interval '1 day' - g * interval '1 second', now()
        FROM generate_series(1, 20000) g, (VALUES (${older}), (${newer})) v(c)`;
      await prove();
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
      expect(await db.message.count({ where: { conversationId: older } })).toBe(40_003);
    }, 60_000);

    describe('when joining takes too long', () => {
      /** Something else keeps the messages of this chat busy for longer than joining may take. */
      const busy = async (id: string, work: () => Promise<unknown>) => {
        const { timeout } = LONG_TX;
        LONG_TX.timeout = 6_000; // the database stops after one
        try {
          await db.$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "conversationId" = ${id} FOR NO KEY UPDATE`;
              await work();
              // Nothing of ours goes on in the database and keeps the chats locked.
              expect(await tx.$queryRaw`SELECT "query" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).toEqual([]);
            },
            { timeout: 30_000 },
          );
        } finally {
          LONG_TX.timeout = timeout;
        }
      };

      const anHourPasses = () => db.chatEvent.updateMany({ where: { kind: 'JOIN_LATER' }, data: { at: ago(HOUR + MINUTE) } });
      const aMinutePasses = () => db.chatEvent.updateMany({ where: { kind: 'JOIN_LATER' }, data: { at: ago(2 * MINUTE) } });

      it('both stay as they were, the message is there, and the first one after an hour tries again', async () => {
        const [older, newer] = await two();
        await staff(sam);
        const before = await conversations();
        await busy(newer, () => prove());
        expect((await conversations()).map((c) => [c.id, c.contactId, c.assignment])).toEqual(before.map((c) => [c.id, c.contactId, c.assignment]));
        expect(await texts(older)).toEqual(['From my number']);
        expect(await texts(newer)).toEqual(['Hidden now', 'It is me']);
        // Nobody on the team can do anything about it, so the line says something else.
        for (const id of [older, newer]) expect(await kinds(id)).toEqual(['JOIN_LATER']);
        // Both would join now. But every try can hold all live events.
        await write(HIDDEN, 'Are you there?');
        await prove('Really me');
        expect(await conversations()).toHaveLength(2);
        await anHourPasses();
        await write(HIDDEN, 'Still there?');
        expect((await conversations()).map((c) => c.id)).toEqual([older]);
        expect(await texts(older)).toEqual(['From my number', 'Hidden now', 'It is me', 'Are you there?', 'Really me', 'Still there?']);
        expect(await kinds(older)).toEqual(['JOINED']);
        expect(await db.chatEvent.count({ where: { kind: { in: ['JOIN_LATER', 'SECOND_CHAT'] } } })).toBe(0);
      });

      it('whoever gives one of them to somebody need not wait an hour', async () => {
        const [older, newer] = await two();
        await staff(sam);
        await busy(newer, () => prove());
        await give(newer, sam); // clicking again and again must not start one try after the other
        expect(await conversations()).toHaveLength(2);
        await aMinutePasses();
        await give(newer, sam);
        expect((await conversations()).map((c) => c.id)).toEqual([older]);
        expect(await kinds(older)).toEqual(['JOINED']);
      });

      it('and then two people have them: the line says again what to do, and the page hears of it each time', async () => {
        const [older, newer] = await two();
        await staff(sam);
        await staff(alex);
        await give(older, sam);
        const lastEvent = async () => (await see(newer)).lastEventId;
        await busy(newer, () => prove());
        const first = await lastEvent();
        expect(first).not.toBeNull();
        await aMinutePasses();
        await give(newer, alex);
        expect(await kinds(newer)).toEqual(['SECOND_CHAT']);
        expect(await lastEvent()).not.toBe(first);
        expect(await db.chatEvent.count({ where: { kind: 'JOIN_LATER' } })).toBe(0);
      });

      it('after a new number: nothing goes to the old one all the same', async () => {
        const [older, newer] = await two();
        await busy(newer, () => notice({ type: 'user_changed_number', user_id: NEXT_ID, previous_user_id: ID }));
        expect((await conversations()).map((c) => c.id)).toEqual([older, newer]);
        expect(JSON.stringify(await db.contact.findMany())).not.toContain(ANN);
        await anHourPasses();
        await write({ id: NEXT_ID }, 'New phone');
        expect((await conversations()).map((c) => c.id)).toEqual([older]);
        expect((await kinds(older)).sort()).toEqual(['JOINED', 'NUMBER_HIDDEN']);
      });
    });

    describe('when WhatsApp says late who took a message in the older one', () => {
      const tick = (id: string, contact: object, status = 'delivered') =>
        on({ contacts: [contact], statuses: [{ id, status, timestamp: unix(new Date()), recipient_user_id: ID }] });
      const answered = async (id: string) => {
        await db.conversation.update({ where: { id }, data: { customerWroteAt: new Date() } });
        await send(id, 'Our answer');
        return posted.at(-1)!.id;
      };
      const ids = async () => (await conversations()).map((c) => c.customerUserId);

      it('only with the user id: what they write goes on in one chat', async () => {
        const [older, newer] = await two();
        const sent = await answered(older);
        await give(older, sam);
        await give(newer, alex);
        await tick(sent, { user_id: ID }, 'read');
        expect(await ids()).toEqual([null, ID]);
        for (let i = 1; i <= 6; i++) expect(await chatOf(await write(HIDDEN, `Question ${i}`))).toBe(newer);
        expect(await texts(older)).toEqual(['From my number', 'Our answer']);
      });

      it('with number and id, and one person has both: they become one', async () => {
        const [older, newer] = await two();
        const sent = await answered(older);
        await give(older, sam);
        await give(newer, sam);
        await staff(sam);
        await tick(sent, { wa_id: ANN, user_id: ID });
        expect((await conversations()).map((c) => [c.id, c.customerUserId, c.contact.waId])).toEqual([[older, ID, ANN]]);
      });

      it('with number and id, and two people have them: both say so, and nothing is mixed', async () => {
        const [older, newer] = await two();
        const sent = await answered(older);
        await give(older, sam);
        await give(newer, alex);
        await tick(sent, { wa_id: ANN, user_id: ID });
        for (const id of [older, newer]) expect(await kinds(id)).toEqual(['SECOND_CHAT']);
        expect(await ids()).toEqual([null, ID]);
        for (let i = 1; i <= 3; i++) expect(await chatOf(await write(HIDDEN, `Question ${i}`))).toBe(newer);
      });

      it('and both have the same id from before: a new number changes both', async () => {
        const [older, newer] = await two();
        await db.conversation.updateMany({ data: { customerUserId: ID } }); // as an earlier version of this app left them
        await give(older, sam);
        await give(newer, alex);
        await notice({ type: 'user_changed_user_id', user_id: NEXT_ID, previous_user_id: ID }, {});
        expect(await ids()).not.toContain(ID);
        expect(JSON.stringify(await db.contact.findMany())).not.toContain(ANN);
        for (const id of [older, newer]) expect(await kinds(id)).toContain('SECOND_CHAT');
      });
    });

    describe('when a message and the notice about a new number come at once', () => {
      /** Runs when the message has found its customer and has not opened a chat yet. */
      const between = (work: () => Promise<unknown>) => {
        const real = (chats as any).chatWith.bind(chats);
        return jest.spyOn(chats as any, 'chatWith').mockImplementationOnce(async (...a: unknown[]) => {
          await work();
          return real(...a);
        });
      };

      it('the notice waits, and then finds the chat', async () => {
        let isDone = false;
        let late: Promise<unknown> | undefined;
        const spy = between(async () => {
          late = notice({ type: 'user_changed_number', user_id: NEXT_ID, previous_user_id: ID }).then(() => (isDone = true));
          await new Promise((done) => setTimeout(done, 400));
          expect(isDone).toBe(false);
        });
        await write(BOTH, 'Hello');
        await late;
        spy.mockRestore();
        expect(isDone).toBe(true);
        expect((await conversations()).map((c) => c.customerUserId)).toEqual([NEXT_ID]);
        expect(JSON.stringify(await db.contact.findMany())).not.toContain(ANN);
      });

      it('and storing the message fails: nothing stays locked', async () => {
        const spy = between(() => Promise.reject(new Error('lost the database')));
        await expect(chats.upsertFromInbound({ organizationId: owner.organizationId, whatsappNumberId: desk.id, waId: ANN, userId: ID })).rejects.toThrow('lost the database');
        spy.mockRestore();
        expect(await db.$queryRaw`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).toEqual([]);
        const started = Date.now();
        await notice({ type: 'user_changed_number', user_id: NEXT_ID, previous_user_id: ID });
        expect(Date.now() - started).toBeLessThan(3_000);
      });

      it('the first message of somebody new, once with the number and once without: one chat has the id', async () => {
        const [first, second] = [{ number: ANN, id: ID }, { id: ID }];
        let late: Promise<string> | undefined;
        const spy = between(async () => {
          late = write(second, 'Hidden');
          await new Promise((done) => setTimeout(done, 400));
        });
        const id = await chatOf(await write(first, 'With my number'));
        spy.mockRestore();
        expect(await chatOf(await late!)).toBe(id);
        expect(await conversations()).toHaveLength(1);
      });

      it('two pairs of chats are joined side by side', async () => {
        const [older, newer] = await two();
        const bob = { number: '15550003009', id: 'US.4400000009' };
        const bobs = await chatOf(await write({ number: bob.number }, 'Bob', ago(3 * HOUR)));
        await write({ id: bob.id }, 'Bob, hidden', ago(2 * HOUR));
        await staff(sam);
        await Promise.all([prove(), write(bob, 'It is Bob')]);
        expect((await conversations()).map((c) => c.id).sort()).toEqual([older, bobs].sort());
        expect(newer).not.toBe(older);
      });
    });

    it('leave no files behind when the version before deletes the chat', async () => {
      const [older, newer] = await two();
      await db.fileCleanup.deleteMany();
      await prove();
      await db.$transaction([
        db.$executeRaw`INSERT INTO "FileCleanup" ("conversationId") SELECT "id" FROM "Conversation" WHERE "id" = ${older} ON CONFLICT DO NOTHING`,
        db.conversation.deleteMany({ where: { id: older } }),
      ]);
      expect((await db.fileCleanup.findMany()).map((f) => f.conversationId).sort()).toEqual([older, newer].sort());
    });

    it('stay two when the number is known with another id: a contradiction', async () => {
      const older = await chatOf(await write({ number: ANN, id: 'US.8' }, 'Somebody else'));
      const newer = await chatOf(await write(HIDDEN, 'Hidden', ago(MINUTE)));
      await send(newer, 'Your number?', owner, { asksForNumber: true });
      await on(event(HIDDEN, { type: 'contacts', contacts: [{ origin: 'contact_request', name: { formatted_name: 'Ann' }, phones: [{ wa_id: ANN }] }] }));
      expect(await conversations()).toHaveLength(2);
      expect(await db.chatEvent.count()).toBe(0);
      expect((await see(newer)).contact.waId).toBe('');
      expect((await see(older)).contact.waId).toBe(ANN);
      const said = (Logger.prototype.warn as jest.Mock).mock.calls.flat().join(' ');
      expect(said).toContain('can be with two people');
      expect(said).not.toContain(ANN);
    });

    it('also when the other id was seen on another number of the same business account', async () => {
      const second = await add();
      await write({ number: ANN, id: 'US.8' }, 'Somebody else', new Date(), second);
      const [older, newer] = [await chatOf(await write({ number: ANN }, 'Old', ago(HOUR))), await chatOf(await write(HIDDEN, 'Hidden', ago(MINUTE)))];
      await send(newer, 'Your number?', owner, { asksForNumber: true });
      await on(event(HIDDEN, { type: 'contacts', contacts: [{ origin: 'contact_request', name: { formatted_name: 'Ann' }, phones: [{ wa_id: ANN }] }] }));
      expect((await conversations()).map((c) => c.id)).toEqual([older, newer]);
    });

    it('but an id on a number of another business account says nothing', async () => {
      const elsewhere = await add({ wabaId: 'another' });
      await write({ number: ANN, id: 'US.8' }, 'The same person, other account', new Date(), elsewhere);
      const older = await chatOf(await write({ number: ANN }, 'Old', ago(HOUR)));
      await write(HIDDEN, 'Hidden', ago(MINUTE));
      await prove();
      expect((await conversations()).map((c) => c.id)).toEqual([older]);
    });

    it('stay two while switched off, and with another number of ours', async () => {
      const [older, newer] = await two();
      env.HIDDEN_NUMBERS_ENABLED = false;
      await prove();
      await give(older, sam);
      await give(newer, sam);
      expect((await conversations()).map((c) => c.id)).toEqual([older, newer]);
      expect(await db.chatEvent.count()).toBe(0);
      env.HIDDEN_NUMBERS_ENABLED = true;

      const second = await add();
      const elsewhere = await chatOf(await write({ number: ANN }, 'On the other number', new Date(), second));
      await prove();
      expect(await conversations()).toHaveLength(1);
      expect((await conversations(second)).map((c) => c.id)).toEqual([elsewhere]);
    });

    it('never touch another workspace', async () => {
      const [older, newer] = await two();
      const first = owner;
      const firstDesk = desk;
      owner = await workspace();
      desk = await add();
      const [a, b] = await two();
      await prove();
      expect((await conversations(firstDesk)).map((c) => c.id)).toEqual([older, newer]);
      expect((await conversations()).map((c) => c.id)).toEqual([a]);
      await expect(see(b, first)).rejects.toThrow('Not Found');
      await expect(chats.joinIfWaiting(first.organizationId, a)).resolves.toBe(a);
    });

    it("take repeated and late events of WhatsApp without doubling anything", async () => {
      const [older] = await two();
      const old = event(HIDDEN, { type: 'text', text: { body: 'Sent earlier, comes late' } }, ago(150 * MINUTE));
      const proof = event({ ...HIDDEN, number: ANN }, { type: 'text', text: { body: 'It is me' } });
      await on(proof);
      await on(proof);
      await on(old);
      await on(old);
      expect(await texts(older)).toEqual(['From my number', 'Sent earlier, comes late', 'Hidden now', 'It is me']);
      expect(await kinds(older)).toEqual(['JOINED']);
      expect(await conversations()).toHaveLength(1);
      expect(realtime.emitChatsJoined).toHaveBeenCalledTimes(1);
    });

    describe('at the same moment', () => {
      /** Whatever comes first: nothing is lost, nothing is there twice, and no error reaches the queue for good. */
      const again = async (work: () => Promise<unknown>) => {
        for (let left = 5; ; left--) {
          try {
            return await work();
          } catch (err) {
            if (!left) throw err;
          }
        }
      };
      const rounds = [1, 2, 3, 4, 5];

      it.each(rounds)('messages of the customer (%i)', async () => {
        const [older] = await two();
        const values = [
          event({ ...HIDDEN, number: ANN }, { type: 'text', text: { body: 'a' } }), event(HIDDEN, { type: 'text', text: { body: 'b' } }),
          event({ number: ANN }, { type: 'text', text: { body: 'c' } }), event({ ...HIDDEN, number: ANN }, { type: 'text', text: { body: 'd' } }),
        ];
        await Promise.all(values.map((v) => again(() => on(v))));
        expect(await conversations()).toHaveLength(1);
        expect((await texts(older)).sort()).toEqual(['From my number', 'Hidden now', 'a', 'b', 'c', 'd']);
        expect((await see(older)).unreadCount).toBe(6);
        expect(await db.chatEvent.count()).toBe(1);
      });

      it.each(rounds)('the other person writes, or leaves a note (%i)', async (round) => {
        const [older, newer] = await two();
        await staff(sam);
        await staff(alex);
        await give(older, sam);
        await deal(newer, alex);
        const work = round % 2
          ? send(newer, 'Alex answers', alex)
          : db.conversationNote.create({ data: { organizationId: owner.organizationId, conversationId: newer, authorId: alex.userId, text: 'Alex notes' } });
        const [done] = await Promise.allSettled([work, again(() => prove())]);
        const left = await conversations();
        if (done.status === 'fulfilled' && left.length === 2) expect(await kinds(newer)).toEqual(['SECOND_CHAT']); // Alex was first
        if (done.status === 'rejected') expect(left).toHaveLength(1); // the joining was first, and nothing went out
        expect(posted.length).toBe(round % 2 && done.status === 'fulfilled' ? 1 : 0);
        // Sam reads nothing that Alex wrote.
        if (left.length === 1) {
          expect(await db.message.count({ where: { conversationId: older, sentByUserId: alex.userId } })).toBe(0);
          expect(await db.conversationNote.count()).toBe(0);
        }
      });

      it.each(rounds)('an assignment (%i)', async () => {
        const [older, newer] = await two();
        await staff(sam);
        await staff(alex);
        await give(older, sam);
        await Promise.allSettled([give(newer, alex), again(() => prove())]);
        const left = await conversations();
        // One chat with one holder, or two that wait. Never one that both of them had by a person's hand.
        expect([1, 2]).toContain(left.length);
        if (left.length === 1) expect(left[0]!.assignment!.userId).toBe(sam.userId);
        else expect(left.map((c) => c.assignment!.userId)).toEqual([sam.userId, alex.userId]);
      });

      it.each([true, false])('a send that is still on its way (it works: %s)', async (works) => {
        const [older, newer] = await two();
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        let arrived!: () => void;
        const reached = new Promise<void>((done) => (arrived = done));
        meta.onRequest = async (call) => {
          if (!call.endsWith('/messages')) return;
          arrived();
          await held;
        };
        if (!works) meta.broken = { path: '/messages', status: 429 };
        const sending = send(newer, 'On its way');
        await reached;
        await prove();
        expect(await conversations()).toHaveLength(1);
        release();
        const sent = await sending;
        expect(sent).toMatchObject({ conversationId: older, status: works ? 'SENT' : 'FAILED' });
        expect(realtime.emitMessageUpdated.mock.calls.at(-1)![2]).toMatchObject({ conversationId: older });
        meta.broken = null;
        meta.onRequest = null;
        if (!works) {
          await api.retry(owner, older, sent.id);
          expect(posted.at(-1)!.body).toMatchObject({ to: `+${ANN}` });
        }
        expect((await texts(older)).filter((t) => t === 'On its way')).toHaveLength(1);
        await settled();
      });
    });
  });
});
