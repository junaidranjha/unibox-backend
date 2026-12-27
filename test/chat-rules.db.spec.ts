import {
  ConversationStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  PrismaClient,
  Role,
} from '@prisma/client';
import { AssignmentsService } from 'src/assignments/assignments.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { ImportedChatsService } from 'src/conversations/imported-chats.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { ListConversationsQueryDto } from 'src/conversations/dto/conversation.dto';
import { NotesService } from 'src/conversations/notes.service';
import { LabelsService } from 'src/labels/labels.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';

/**
 * Rules that live in SQL (filters, locks, unique keys), tested on a real PostgreSQL. Skipped unless
 * TEST_DATABASE_URL points at a migrated database whose name contains "test":
 *   DATABASE_URL=$TEST_DATABASE_URL npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx jest test/chat-rules
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) {
  throw new Error('TEST_DATABASE_URL must name a test database');
}
const suite = url ? describe : describe.skip;

const noKey = new CredentialsService({ get: () => '' } as never);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number): Date => new Date(Date.now() - ms);

suite('chat rules on a real database', () => {
  let db: PrismaClient;
  let chats: ConversationsService;
  let notes: NotesService;
  const alerts = { mentioned: jest.fn() };
  let labels: LabelsService;
  let assignments: AssignmentsService;
  let numbers: WhatsAppNumbersService;
  const live = {
    emitConversationUpdated: jest.fn(),
    emitConversationCreated: jest.fn(),
    emitNoteCreated: jest.fn(),
    emitNumberUpdated: jest.fn(),
    numberViewers: jest.fn().mockResolvedValue([]),
    emitConversationAssigned: jest.fn(),
  };

  let orgId: string;
  let otherOrgId: string;
  let owner: AuthenticatedUser;
  let sara: AuthenticatedUser; // works on `sales`
  let omar: AuthenticatedUser; // works on `support`
  let stranger: AuthenticatedUser; // owner of another organization
  let sales: string;
  let support: string;
  let serial = 0;

  const person = async (organizationId: string, name: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `${name}-${Date.now()}-${Math.random()}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const number = async (organizationId: string, displayName: string, staff: AuthenticatedUser[]) =>
    (
      await db.whatsAppNumber.create({
        data: {
          organizationId,
          displayName,
          displayPhone: '+1',
          phoneNumberId: `${displayName}-${Date.now()}-${Math.random()}`,
          accessToken: 't',
          assignments: { create: staff.map(({ userId }) => ({ organizationId, userId })) },
        },
      })
    ).id;
  const chat = async (waId: string, whatsappNumberId = sales, organizationId = orgId) =>
    (await chats.upsertFromInbound({ organizationId, whatsappNumberId, waId, profileName: waId }))
      .conversation.id;
  const receive = async (conversationId: string, text: string, timestamp = new Date(), organizationId = orgId) =>
    (
      await chats.recordInboundMessage({
        conversationId,
        organizationId,
        waMessageId: `in-${++serial}`,
        type: MessageType.TEXT,
        text,
        timestamp,
      })
    ).message;
  const write = async (conversationId: string, text: string) =>
    (
      await chats.recordOutboundPlaceholder({
        conversationId,
        organizationId: orgId,
        sentByUserId: sara.userId,
        text,
      })
    ).message;
  const phoneSent = (conversationId: string, waMessageId: string, text: string, timestamp = new Date()) =>
    chats.recordSentElsewhere({
      conversationId,
      organizationId: orgId,
      waMessageId,
      type: MessageType.TEXT,
      text,
      timestamp,
    });
  const row = (id: string) => db.conversation.findUniqueOrThrow({ where: { id } });
  const find = async (user: AuthenticatedUser, query: Partial<ListConversationsQueryDto>) =>
    (await chats.list(user, { page: 1, limit: 50, ...query } as ListConversationsQueryDto)).data;
  const ids = async (user: AuthenticatedUser, query: Partial<ListConversationsQueryDto>) =>
    (await find(user, query)).map((c) => c.id);

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url });
    chats = new ConversationsService(
      db as never,
      { toClientUrl: (_id: string, stored: string | null) => stored } as never,
      live as never,
    );
    notes = new NotesService(db as never, chats, live as never, alerts as never);
    labels = new LabelsService(db as never, chats);
    assignments = new AssignmentsService(db as never, chats, live as never);
    numbers = new WhatsAppNumbersService(db as never, live as never, noKey, { markChats: jest.fn(), start: jest.fn() } as never, {} as never);

    const org = (name: string) =>
      db.organization.create({ data: { name, slug: `${name}-${Date.now()}-${Math.random()}` } });
    orgId = (await org('test-a')).id;
    otherOrgId = (await org('test-b')).id;
    owner = await person(orgId, 'Olivia', Role.OWNER);
    sara = await person(orgId, 'Sara', Role.AGENT);
    omar = await person(orgId, 'Omar', Role.AGENT);
    stranger = await person(otherOrgId, 'Eve', Role.OWNER);
    sales = await number(orgId, 'sales', [sara]);
    support = await number(orgId, 'support', [omar]);
  });

  afterAll(async () => {
    await db.organization.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
    await db.user.deleteMany({
      where: { id: { in: [owner, sara, omar, stranger].map((u) => u.userId) } },
    });
    await db.$disconnect();
  });

  describe('what a phone sends by itself', () => {
    const start = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    const at = (seconds: number) => new Date(start + seconds * 1000);
    const state = async (id: string) => {
      const { waitingSince, unreadCount, lastMessagePreview } = await row(id);
      return { waitingSince, unreadCount, lastMessagePreview };
    };

    it('answers nobody: the customer still waits and the chat stays unread, whichever event comes first', async () => {
      const [first, second] = [await chat('5550101'), await chat('5550102')];
      await receive(first, 'Are you open?', at(0));
      await phoneSent(first, 'auto-1', 'Thanks, we will be right back', at(5));
      await phoneSent(second, 'auto-2', 'Thanks, we will be right back', at(0));
      await receive(second, 'Are you open?', at(0));
      for (const id of [first, second]) {
        expect(await state(id)).toMatchObject({ waitingSince: at(0), unreadCount: 1 });
        expect(await db.message.count({ where: { conversationId: id, isAutomatic: true } })).toBe(1);
        // The list goes on showing what the customer asked, at its time.
        expect(await row(id)).toMatchObject({ lastMessagePreview: 'Are you open?', lastMessageAt: at(0) });
      }
    });

    it('does not take the place of the question in the list, also when it stood there first', async () => {
      const [later, alone] = [await chat('5550115'), await chat('5550116')];
      await phoneSent(later, 'auto-7', 'Thanks, we will be right back', at(4));
      expect((await row(later)).lastMessagePreview).toBe('Thanks, we will be right back');
      await receive(later, 'Are you open?', at(2));
      expect(await row(later)).toMatchObject({ lastMessagePreview: 'Are you open?', lastMessageAt: at(2), unreadCount: 1 });
      // Nothing but the answer of the phone is left.
      await receive(alone, 'Are you open?', at(0));
      await phoneSent(alone, 'auto-8', 'Thanks', at(1));
      await db.message.deleteMany({ where: { conversationId: alone, isAutomatic: false } });
      const { id } = await db.message.findFirstOrThrow({ where: { conversationId: alone } });
      await db.conversation.update({ where: { id: alone }, data: { lastMessageId: id, lastMessagePreview: 'Thanks', lastMessageAt: at(1) } });
      await receive(alone, 'Hello?', at(1));
      expect((await row(alone)).lastMessagePreview).toBe('Hello?');
    });

    it('also when the phone sends its older messages in pieces, the later one first', async () => {
      const imported = new ImportedChatsService(db as never, chats);
      const number = await db.whatsAppNumber.findUniqueOrThrow({ where: { id: sales } });
      const piece = (waMessageId: string, direction: 'INBOUND' | 'OUTBOUND', text: string, timestamp: Date) =>
        imported.store(
          number,
          [{ waId: '5550117', messages: [{ waMessageId, direction, type: MessageType.TEXT, text, status: 'DELIVERED', timestamp } as never] }],
          { settledAt: at(-10), until: at(30) } as never,
        );
      await piece('auto-9', 'OUTBOUND', 'Thanks', at(2));
      await piece('ask-9', 'INBOUND', 'Are you open?', at(0));
      const chatOfIt = await db.conversation.findFirstOrThrow({ where: { contact: { waId: '5550117' } } });
      expect(chatOfIt).toMatchObject({ lastMessagePreview: 'Are you open?', lastMessageAt: at(0) });
    });

    it('leaves everything unread that was, also when it comes before the message that caused it', async () => {
      const [waits, wasRead] = [await chat('5550113'), await chat('5550114')];
      for (const id of [waits, wasRead]) {
        await receive(id, 'Hello', at(-3000));
        await phoneSent(id, `real-${id}`, 'Hi', at(-2000));
        for (const seconds of [-900, -600, -300]) await receive(id, 'Are you open?', at(seconds));
      }
      await phoneSent(waits, 'auto-5', 'Thanks', at(1));
      await receive(waits, 'Hello?', at(0));
      expect(await state(waits)).toMatchObject({ waitingSince: at(-900), unreadCount: 4 });
      // In the usual order, what somebody has read stays read.
      await receive(wasRead, 'Hello?', at(0));
      await phoneSent(wasRead, 'auto-6', 'Thanks', at(1));
      await chats.markRead(owner, wasRead);
      await receive(wasRead, 'Anybody?', at(30));
      expect(await state(wasRead)).toMatchObject({ waitingSince: at(-900), unreadCount: 1 });
    });

    it('is not the same as an answer: after six seconds, or without a new message, or from here', async () => {
      const [late, onItsOwn, fromHere] = [await chat('5550103'), await chat('5550104'), await chat('5550105')];
      const first = await chat('5550112');
      await phoneSent(first, 'real-0', 'Your order is here', at(0));
      await receive(first, 'Thanks!', at(3));
      expect(await db.message.count({ where: { conversationId: first, isAutomatic: true } })).toBe(0);
      await receive(late, 'Are you open?', at(0));
      await phoneSent(late, 'real-1', 'Yes, until six', at(6));
      await phoneSent(onItsOwn, 'real-2', 'Your order is here', at(0));
      await receive(fromHere, 'Are you open?', new Date());
      const { id } = await write(fromHere, 'Yes');
      await chats.markMessageSent(id, 'sent-1');
      for (const chatId of [late, onItsOwn, fromHere]) {
        expect(await state(chatId)).toMatchObject({ waitingSince: null, unreadCount: 0 });
        expect(await db.message.count({ where: { conversationId: chatId, isAutomatic: true } })).toBe(0);
      }
    });

    it('does not stand in the way of the real answer', async () => {
      const id = await chat('5550106');
      await receive(id, 'Are you open?', at(0));
      await phoneSent(id, 'auto-3', 'Thanks', at(1));
      await phoneSent(id, 'real-3', 'Yes, until six', at(20));
      expect(await state(id)).toMatchObject({ waitingSince: null, unreadCount: 0 });
    });

    it('answers nobody either when it is fetched after a time without a connection', async () => {
      const id = await chat('5550107');
      const missed = { settledAt: at(-10), until: at(30) };
      const stored = (waMessageId: string, direction: MessageDirection, timestamp: Date) => ({
        organizationId: orgId, waMessageId, direction, type: MessageType.TEXT, text: waMessageId, timestamp,
      });
      await chats.settle([id], missed.settledAt);
      await chats.recordHistory(id, [stored('gap-1', 'INBOUND', at(0)), stored('gap-2', 'OUTBOUND', at(1))], missed);
      await chats.settleHistory(id, missed);
      expect(await state(id)).toMatchObject({ waitingSince: at(0), unreadCount: 1, lastMessagePreview: 'gap-1' });
    });

    it('is not found by searching, or its words would find every chat', async () => {
      const id = await chat('5550117');
      await receive(id, 'Do you sell marmalade?', at(0));
      await phoneSent(id, 'auto-9', 'Marmalade shop: we are back at nine', at(1));
      const [found] = await find(owner, { q: 'marmalade' });
      expect(found).toMatchObject({ id, matchedText: 'Do you sell marmalade?', lastMessagePreview: 'Do you sell marmalade?' });
      expect(await ids(owner, { q: 'back at nine' })).toEqual([]);
    });

    it('answers nobody when older chats are counted as dealt with', async () => {
      const id = await chat('5550108');
      await receive(id, 'Are you open?', at(0));
      await phoneSent(id, 'auto-4', 'Thanks', at(1));
      await chats.settle([id], at(30));
      await chats.refreshWaiting(id);
      expect((await state(id)).waitingSince).toEqual(at(0));
    });

    it('is told by the times of WhatsApp, not by when the events reach us', async () => {
      const [late, busy] = [await chat('5550110'), await chat('5550111')];
      const sent = (seconds: number) => ({ timestamp: String(at(seconds).getTime() / 1000) });
      const event = (conversationId: string, waMessageId: string, arrives: number, wasSent: number) => ({
        conversationId, organizationId: orgId, waMessageId, type: MessageType.TEXT, text: waMessageId, timestamp: at(arrives), metadata: sent(wasSent),
      });
      await chats.recordInboundMessage(event(late, 'q-1', 1, 0));
      await chats.recordSentElsewhere(event(late, 'greeting', 15, 1)); // delivered late
      expect((await state(late)).waitingSince).toEqual(at(1));
      await chats.recordInboundMessage(event(busy, 'q-2', 40, 0));
      await chats.recordSentElsewhere(event(busy, 'typed', 41, 30)); // both came at once, after a pause
      expect((await state(busy)).waitingSince).toBeNull();
    });

    it('is not what a teammate wrote here who has left since', async () => {
      const id = await chat('5550109');
      const { message } = await chats.recordOutboundPlaceholder({
        conversationId: id, organizationId: orgId, sentByUserId: sara.userId, text: 'Yes', clientId: 'from-here',
      });
      await chats.markMessageSent(message.id, 'sent-2');
      await db.message.update({ where: { id: message.id }, data: { sentByUserId: null } });
      await receive(id, 'Are you open?', new Date(message.createdAt.getTime() - 2000)); // it comes late
      expect((await state(id)).waitingSince).toBeNull();
    });

    it('is seen when both events come at the same moment', async () => {
      for (let i = 0; i < 12; i++) {
        const id = await chat(`55502${i}`);
        await Promise.all([receive(id, 'Are you open?', at(0)), phoneSent(id, `auto-same-${i}`, 'Thanks', at(1))]);
        expect(await state(id)).toMatchObject({ waitingSince: at(0), unreadCount: 1 });
      }
    });
  });

  describe('who sees what', () => {
    it("shows an agent the same customer's other chats only where the agent may see them", async () => {
      const onSales = await chat('5550001');
      const onSupport = await chat('5550001', support);
      expect((await chats.related(owner, onSales)).map((c) => c.id)).toEqual([onSupport]);
      expect(await chats.related(sara, onSales)).toEqual([]);
    });

    it('never finds hidden chats by searching, in messages, notes, names or labels', async () => {
      const hidden = await chat('Zebediah', support);
      await receive(hidden, 'the turquoise lamp');
      await notes.create(owner, hidden, { text: 'wants turquoise only' });
      await labels.attach(owner, hidden, (await labels.create(owner, 'turquoise-fans')).id);
      for (const q of ['turquoise lamp', 'turquoise only', 'Zebediah', 'turquoise-fans']) {
        expect(await ids(owner, { q })).toEqual([hidden]);
        expect(await ids(omar, { q })).toEqual([hidden]);
        expect(await ids(sara, { q })).toEqual([]);
        expect(await ids(stranger, { q })).toEqual([]);
      }
    });

    it('keeps notes, messages and labels from people who cannot open the chat', async () => {
      const hidden = await chat('5550002', support);
      await expect(notes.list(sara, hidden)).rejects.toThrow();
      await expect(notes.create(sara, hidden, { text: 'x' })).rejects.toThrow();
      await expect(notes.list(stranger, hidden)).rejects.toThrow();
      await expect(chats.listMessages(sara, hidden, { limit: 10 } as never)).rejects.toThrow();
      const label = await labels.create(owner, 'vip');
      await expect(labels.attach(sara, hidden, label.id)).rejects.toThrow();
    });

    it("refuses another organization's label", async () => {
      const mine = await chat('5550003');
      const theirs = await labels.create(stranger, 'theirs');
      await expect(labels.attach(owner, mine, theirs.id)).rejects.toThrow(/Label not found/);
      await expect(labels.remove(owner, theirs.id)).rejects.toThrow();
    });

    it('drops mentions of people who cannot open the chat, and counts the rest until read', async () => {
      const id = await chat('5550004');
      const note = await notes.create(owner, id, {
        text: 'hi',
        mentionedUserIds: [sara.userId, omar.userId, stranger.userId, owner.userId],
      });
      expect(note.mentionedUserIds).toEqual([sara.userId]);
      expect(alerts.mentioned).toHaveBeenLastCalledWith(orgId, note); // so nobody else hears of it either
      expect((await chats.counts(sara)).mentions).toEqual([id]);
      expect((await chats.counts(omar)).mentions).toEqual([]);

      // Losing access also ends the mention.
      await assignments.assign(owner, id, omar.userId);
      expect((await chats.counts(sara)).mentions).toEqual([]);
      await assignments.unassign(owner, id);
      await chats.markRead(sara, id);
      expect((await chats.counts(sara)).mentions).toEqual([]);
    });
  });

  describe('waiting for a reply', () => {
    it('starts at the first unanswered message and ends with a reply from the phone', async () => {
      const id = await chat('5551001');
      const first = await receive(id, 'hello?', ago(10 * MINUTE));
      await receive(id, 'anyone?', ago(5 * MINUTE));
      expect((await row(id)).waitingSince).toEqual(first.createdAt);
      await phoneSent(id, 'phone-1', 'yes');
      expect(await row(id)).toMatchObject({ waitingSince: null, unreadCount: 0 });
    });

    const fromGateway = (waMessageId: string, text: string, timestamp: Date) => ({
      organizationId: orgId,
      waMessageId,
      direction: MessageDirection.INBOUND,
      type: MessageType.TEXT,
      text,
      timestamp,
    });

    it('starts for a customer a QR number missed, also when fetching the chat fails halfway at first', async () => {
      const id = await chat('5551003');
      await chats.updateStatus(owner, id, ConversationStatus.RESOLVED);
      const missed = { settledAt: ago(3 * 60 * MINUTE), until: ago(MINUTE) };
      const fetched = [
        fromGateway('m-1', 'long before', ago(DAY)),
        fromGateway('m-2', 'are you there?', ago(60 * MINUTE)),
        fromGateway('m-3', 'hello?', ago(30 * MINUTE)),
      ];
      const fetchAgain = async () => {
        await chats.settle([id], missed.settledAt);
        await chats.recordHistory(id, fetched, missed);
        await chats.settleHistory(id, missed);
      };
      const crash = jest.spyOn(chats, 'markMissed').mockRejectedValueOnce(new Error('crash'));
      await expect(fetchAgain()).rejects.toThrow('crash');
      crash.mockRestore();
      expect(await db.message.count({ where: { conversationId: id } })).toBe(0);
      await fetchAgain();
      await fetchAgain();
      expect(await row(id)).toMatchObject({ status: 'OPEN', unreadCount: 2, waitingSince: fetched[1].timestamp });
    });

    it('and a fetched chat and live messages in it do not block each other', async () => {
      const id = await chat('5551904');
      const missed = { settledAt: ago(3 * 60 * MINUTE), until: new Date(Date.now() + MINUTE) };
      for (let round = 0; round < 5; round++) {
        const all = Array.from({ length: 12 }, (_, i) => fromGateway(`b-${round}-${i}`, `Message ${i}`, ago((60 - i) * MINUTE)));
        await Promise.all([
          chats.recordHistory(id, all, missed),
          ...[...all].reverse().map((m) => chats.recordInboundMessage({ ...m, conversationId: id })),
        ]);
      }
      expect(await db.message.count({ where: { conversationId: id } })).toBe(60);
      expect((await row(id)).unreadCount).toBe(60);
    });

    it('keeps a fetched file for a message that was stored without one, and shows the newest message', async () => {
      const id = await chat('5551905');
      const [photo, last] = [{ ...fromGateway('f-1', '', ago(DAY)), type: MessageType.IMAGE }, fromGateway('f-2', 'the newest', ago(60 * MINUTE))];
      const nothing = { settledAt: new Date(), until: null };
      expect(await chats.recordHistory(id, [last, photo], nothing)).toHaveLength(2);
      expect(await chats.recordHistory(id, [{ ...photo, mediaUrl: 'media/x' }, last], nothing)).toEqual([]);
      expect(await chats.recordHistory(id, [], nothing)).toEqual([]);
      expect(await db.message.findFirst({ where: { waMessageId: 'f-1' } })).toMatchObject({ mediaUrl: 'media/x' });
      expect(await row(id)).toMatchObject({ lastMessagePreview: 'the newest', unreadCount: 0 });
    });

    it('is the same as before after Resolve and Undo', async () => {
      const id = await chat('5551002');
      const nothing = { settledAt: new Date(), until: null };
      await chats.recordHistory(id, [fromGateway('old-1', 'an old question', ago(90 * DAY))], nothing);
      await chats.settleHistory(id, nothing); // imported history is not waiting
      expect((await row(id)).waitingSince).toBeNull();
      await chats.updateStatus(owner, id, ConversationStatus.RESOLVED);
      await chats.updateStatus(owner, id, ConversationStatus.OPEN);
      expect((await row(id)).waitingSince).toBeNull();

      const fresh = await receive(id, 'a new question');
      await chats.updateStatus(owner, id, ConversationStatus.RESOLVED);
      expect((await row(id)).waitingSince).toBeNull();
      await chats.updateStatus(owner, id, ConversationStatus.OPEN);
      expect((await row(id)).waitingSince).toEqual(fresh.createdAt);
    });

    it('counts only new messages when a customer writes to a resolved chat', async () => {
      const id = await chat('5551003');
      await receive(id, 'thanks, bye', ago(20 * MINUTE));
      await chats.updateStatus(owner, id, ConversationStatus.RESOLVED);
      const next = await receive(id, 'one more thing');
      expect(await row(id)).toMatchObject({ status: 'OPEN', waitingSince: next.createdAt });
    });

    it('keeps a message that arrives late in its place', async () => {
      const id = await chat('5551004');
      const newest = await receive(id, 'second');
      await receive(id, 'first, delayed', ago(60 * MINUTE));
      const stored = await row(id);
      expect(stored).toMatchObject({ lastMessageId: newest.id, lastMessagePreview: 'second', unreadCount: 2 });
      expect(Date.now() - stored.waitingSince!.getTime()).toBeGreaterThan(59 * MINUTE);
    });
  });

  describe('our own sends coming back', () => {
    const status = async (id: string) =>
      db.message.findUniqueOrThrow({ where: { id }, select: { status: true, waMessageId: true } });

    it('confirms the message being sent, not an older identical one', async () => {
      const id = await chat('5552001');
      const older = await write(id, 'ok');
      await chats.markMessageFailed(older.id, { reason: 'unknown', canRetry: false });
      const current = await write(id, 'ok');
      expect((await phoneSent(id, 'echo-1', 'ok'))?.message.id).toBe(current.id);
      await chats.markMessageSent(current.id, 'echo-1');
      expect(await status(current.id)).toEqual({ status: 'SENT', waMessageId: 'echo-1' });
      expect((await status(older.id)).status).toBe('FAILED');
    });

    it('only matches the same text', async () => {
      const id = await chat('5552002');
      const pending = await write(id, 'price is 40');
      expect((await phoneSent(id, 'echo-2', 'something else'))?.created).toBe(true);
      expect((await status(pending.id)).status).toBe('PENDING');
    });

    it('moves the id, with its receipt, to the message the provider answered for', async () => {
      const id = await chat('5552003');
      const older = await write(id, 'same');
      await chats.markMessageFailed(older.id, { reason: 'unknown', canRetry: false });
      await phoneSent(id, 'echo-3', 'same'); // taken for the older one
      const current = await write(id, 'same');
      await chats.updateMessageStatus(sales, 'echo-3', MessageStatus.DELIVERED);
      await chats.markMessageSent(current.id, 'echo-3');
      expect(await status(current.id)).toEqual({ status: 'DELIVERED', waMessageId: 'echo-3' });
      expect(await status(older.id)).toEqual({ status: 'FAILED', waMessageId: null });
    });

    it('leaves one message when the event came before the answer', async () => {
      const id = await chat('5552004');
      const mine = await write(id, 'quick');
      await db.message.create({
        data: {
          organizationId: orgId,
          conversationId: id,
          direction: MessageDirection.OUTBOUND,
          text: 'quick',
          status: MessageStatus.SENT,
          waMessageId: 'echo-4',
        },
      });
      await chats.markMessageSent(mine.id, 'echo-4');
      expect(await db.message.count({ where: { conversationId: id } })).toBe(1);
      expect((await row(id)).lastMessageId).toBe(mine.id);
    });
  });

  it('stores messages that hit one chat at the same moment', async () => {
    const id = await chat('5553001');
    await receive(id, 'hello');
    for (let round = 0; round < 8; round++) {
      await Promise.all([
        ...[1, 2, 3].map((n) => write(id, `reply ${round}-${n}`)),
        ...[1, 2, 3].map((n) => receive(id, `question ${round}-${n}`)),
        chats.refreshWaiting(id),
        chats.refreshWaiting(id),
      ]);
    }
    expect(await db.message.count({ where: { conversationId: id } })).toBe(49);
  });

  describe('lists and search', () => {
    it('leaves finished chats out of "Unassigned"', async () => {
      const open = await chat('5554001');
      const done = await chat('5554002');
      await chats.updateStatus(owner, done, ConversationStatus.RESOLVED);
      const found = await ids(owner, { scope: 'unassigned' } as never);
      expect(found).toContain(open);
      expect(found).not.toContain(done);
    });

    it('shows the newest matching message and treats % and _ as plain text', async () => {
      const id = await chat('5554003');
      await receive(id, 'Discount of 25% please', ago(2 * MINUTE));
      await receive(id, 'and 25% again', ago(MINUTE));
      const [found] = await find(owner, { q: '25%' });
      expect(found).toMatchObject({ id, matchedText: 'and 25% again' });
      expect(await ids(owner, { q: '2_%' })).toEqual([]);
    });
  });

  it('reuses a label in any letter case, but not one that merely looks similar', async () => {
    const vip = await labels.create(owner, 'V-P');
    expect((await labels.create(owner, 'v-p')).id).toBe(vip.id);
    expect((await labels.create(owner, 'V_P')).id).not.toBe(vip.id);
    expect((await labels.create(owner, '%')).name).toBe('%');
  });

  describe('handing a chat to a teammate', () => {
    const holder = async (conversationId: string) =>
      (await db.conversationAssignment.findUnique({ where: { conversationId } }))?.userId;
    const allow = (user: AuthenticatedUser, canHandOver: boolean) =>
      db.membership.update({ where: { id: user.membershipId }, data: { canHandOver } });

    beforeEach(() => live.emitConversationAssigned.mockClear());
    afterEach(() => allow(sara, false));

    it('needs permission, which nobody has at first', async () => {
      const id = await chat('ho-1');
      await assignments.assign(sara, id, sara.userId);
      await expect(assignments.assign(sara, id, omar.userId)).rejects.toThrow(/Ask an owner/);
      expect(await holder(id)).toBe(sara.userId);
    });

    it('moves their own or an unassigned chat, also to someone on another number', async () => {
      await allow(sara, true);
      const own = await chat('ho-2');
      await assignments.assign(sara, own, sara.userId);
      const free = await chat('ho-3');
      for (const id of [own, free]) {
        await assignments.assign(sara, id, omar.userId);
        expect(await holder(id)).toBe(omar.userId);
        expect(live.emitConversationAssigned).toHaveBeenLastCalledWith(
          orgId,
          omar.userId,
          expect.objectContaining({ assignedByName: 'Sara' }),
        );
      }
      expect(await ids(omar, {})).toEqual(expect.arrayContaining([own, free]));
      const left = await ids(sara, {});
      expect(left).not.toContain(own);
      expect(left).not.toContain(free);
    });

    it('is new to whoever got it, until that person opens it', async () => {
      await allow(sara, true);
      const id = await chat('ho-8');
      await assignments.assign(sara, id, sara.userId);
      expect((await chats.get(sara, id)).assignment).toMatchObject({ isNew: false, givenByName: null });
      const before = await chats.counts(omar);
      await assignments.assign(sara, id, omar.userId);
      const given = { isNew: true, givenById: sara.userId, givenByName: 'Sara' };
      expect((await chats.get(omar, id)).assignment).toMatchObject(given);
      const after = await chats.counts(omar);
      const newOnSales = (c: { givenByNumber: Record<string, number> }) => c.givenByNumber[sales] ?? 0;
      expect([newOnSales(after), after.attention]).toEqual([newOnSales(before) + 1, before.attention + 1]);
      const newer = await chat('ho-9', support);
      await receive(newer, 'hello', new Date());
      await assignments.assign(omar, newer, omar.userId);
      const place = async (chatId: string) => (await ids(omar, { scope: 'mine' })).indexOf(chatId);
      expect(await place(id)).toBeLessThan(await place(newer)); // however old it is

      await chats.markRead(owner, id); // somebody else looking does not count
      expect((await chats.get(omar, id)).assignment).toMatchObject(given);
      await chats.markRead(omar, id);
      expect((await chats.get(omar, id)).assignment).toMatchObject({ ...given, isNew: false });
      expect((await chats.counts(omar)).givenByNumber).toEqual(before.givenByNumber);
      expect(await place(id)).toBeGreaterThan(await place(newer));

      // Assigning the same person again is no news. Coming back to them later is.
      await assignments.assign(owner, id, omar.userId);
      expect((await chats.get(omar, id)).assignment?.isNew).toBe(false);
      await assignments.assign(owner, id, sara.userId);
      await assignments.assign(owner, id, omar.userId);
      expect((await chats.get(omar, id)).assignment?.isNew).toBe(true);
    });

    it("never moves a colleague's chat or one on a number they do not work on", async () => {
      await allow(sara, true);
      const theirs = await chat('ho-4');
      await assignments.assign(owner, theirs, omar.userId);
      const elsewhere = await chat('ho-5', support);
      live.emitConversationAssigned.mockClear();
      for (const id of [theirs, elsewhere]) {
        await expect(assignments.assign(sara, id, owner.userId)).rejects.toThrow(/no longer yours/);
      }
      expect(await holder(theirs)).toBe(omar.userId);
      expect(await holder(elsewhere)).toBeUndefined();
      expect(live.emitConversationAssigned).not.toHaveBeenCalled();
    });

    it('stays inside the team, and does not choose by itself', async () => {
      await allow(sara, true);
      const id = await chat('ho-6');
      await expect(assignments.assign(sara, id, stranger.userId)).rejects.toThrow(/your team/);
      await expect(assignments.assign(sara, id, undefined)).rejects.toThrow(/Choose who/);
      const foreign = await number(otherOrgId, 'foreign', []);
      const hidden = await chat('ho-7', foreign, otherOrgId);
      await expect(assignments.assign(sara, hidden, omar.userId)).rejects.toThrow();
      expect(await holder(id)).toBeUndefined();
      expect(await holder(hidden)).toBeUndefined();
    });
  });

  it('tells people who lose a number, not only those who keep it', async () => {
    const id = await number(orgId, 'spare', [sara]);
    live.numberViewers.mockResolvedValue([owner.userId, sara.userId]);
    await numbers.assignUsers(orgId, id, { userIds: [omar.userId, stranger.userId] });
    expect(live.emitNumberUpdated).toHaveBeenLastCalledWith(orgId, id, [owner.userId, sara.userId]);
    expect(await db.numberAssignment.findMany({ where: { whatsappNumberId: id }, select: { userId: true } })).toEqual([
      { userId: omar.userId },
    ]);
    await numbers.remove(orgId, id);
    expect(live.emitNumberUpdated).toHaveBeenLastCalledWith(orgId, id, [owner.userId, sara.userId]);
  });
});
