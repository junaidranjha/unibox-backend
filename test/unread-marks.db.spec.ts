import { MessageDirection, MessageType, PrismaClient, Role } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { UpdateUnreadDto } from 'src/conversations/dto/conversation.dto';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const ago = (ms: number): Date => new Date(Date.now() - ms);

databaseSuite('marking a chat as unread', () => {
  let db: PrismaClient;
  let chats: ConversationsService;
  const live = { emitConversationUpdated: jest.fn(), emitConversationCreated: jest.fn() };
  let serial = 0;
  let orgId: string;
  let owner: AuthenticatedUser;
  let sara: AuthenticatedUser; // an agent who works on `desk`
  let omar: AuthenticatedUser; // an agent who does not
  let desk: string;
  let id: string; // a chat where the customer waits, read by the team

  const person = async (organizationId: string, name: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `u${++serial}-${Date.now()}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async () => (await db.organization.create({ data: { name: 'O', slug: `u${++serial}-${Date.now()}` } })).id;
  const receive = (text: string, timestamp = new Date()) =>
    chats.recordInboundMessage({ conversationId: id, organizationId: orgId, waMessageId: `in-${++serial}`, type: MessageType.TEXT, text, timestamp });
  const phoneSent = (text: string, timestamp = new Date()) =>
    chats.recordSentElsewhere({ conversationId: id, organizationId: orgId, waMessageId: `out-${++serial}`, type: MessageType.TEXT, text, timestamp });
  const write = async (by = owner) =>
    (await chats.recordOutboundPlaceholder({ conversationId: id, organizationId: orgId, sentByUserId: by.userId, text: 'Yes', clientId: `c${++serial}` })).message;
  const taken = async (messageId: string): Promise<string> => {
    const waId = `wa-${++serial}`;
    await chats.markMessageSent(messageId, waId);
    return waId;
  };
  /** So that the next thing has another time. */
  const later = () => new Promise((done) => setTimeout(done, 3));
  const set = (user: AuthenticatedUser, dto: UpdateUnreadDto) => chats.updateUnread(user, id, dto);
  const mark = (user = sara) => set(user, { marked: true });
  const shown = async (user = owner) => {
    const { unreadMark, unreadCount } = await chats.get(user, id);
    return { by: unreadMark && unreadMark.userId, count: unreadCount };
  };

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: testDatabaseUrl });
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, live as never);
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    orgId = await workspace();
    owner = await person(orgId, 'Olivia', Role.OWNER);
    sara = await person(orgId, 'Sara', Role.AGENT);
    omar = await person(orgId, 'Omar', Role.AGENT);
    ({ id: desk } = await db.whatsAppNumber.create({
      data: {
        organizationId: orgId, displayName: 'Desk', displayPhone: '+1', phoneNumberId: `n${++serial}-${Date.now()}`, accessToken: 't',
        assignments: { create: { organizationId: orgId, userId: sara.userId } },
      },
    }));
    ({ id } = (await chats.upsertFromInbound({ organizationId: orgId, whatsappNumberId: desk, waId: '15550003001', profileName: 'Ann' })).conversation);
    await receive('Can I come at ten?', ago(10 * MINUTE));
    await chats.markRead(owner, id);
  });
  afterEach(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
  });
  afterAll(() => db.$disconnect());

  it('is seen by everybody who sees the chat, and only its owner clears it by opening the chat', async () => {
    expect((await mark()).unreadMark).toEqual({ userId: sara.userId, userName: 'Sara' });
    expect(live.emitConversationUpdated).toHaveBeenLastCalledWith(orgId, desk, expect.objectContaining({ id, unreadMark: { userId: sara.userId, userName: 'Sara' } }));
    await chats.markRead(owner, id);
    expect(await shown()).toEqual({ by: sara.userId, count: 0 });
    await chats.markRead(sara, id);
    expect(await shown()).toEqual({ by: null, count: 0 });
    expect(live.emitConversationUpdated).toHaveBeenLastCalledWith(orgId, desk, expect.objectContaining({ unreadMark: null }));
  });

  it('changes neither the waiting time nor the place in the list', async () => {
    const before = await db.conversation.findUniqueOrThrow({ where: { id } });
    await mark();
    expect(await db.conversation.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(before.waitingSince).not.toBeNull();
  });

  it('counts as one unread chat, also when it was given to somebody who has not opened it', async () => {
    expect(await chats.counts(owner)).toMatchObject({ unread: 0, attention: 0 });
    await db.conversationAssignment.create({ data: { organizationId: orgId, conversationId: id, userId: sara.userId, assignedById: owner.userId, isNew: true } });
    expect(await chats.counts(sara)).toMatchObject({ unread: 0, attention: 1 });
    await mark(owner);
    expect(await chats.counts(sara)).toMatchObject({ unread: 1, attention: 1, unreadByNumber: { [desk]: 1 } });
    await receive('Hello?');
    expect(await chats.counts(sara)).toMatchObject({ unread: 1, attention: 1 });
    expect(await chats.counts(omar)).toMatchObject({ unread: 0, attention: 0 });
  });

  it('cannot be set or removed by somebody who does not see the chat', async () => {
    const stranger = await person(await workspace(), 'Eve', Role.OWNER);
    for (const dto of [{ marked: true }, { marked: false, count: 0 }, { marked: false, count: 3 }]) {
      await expect(set(omar, dto)).rejects.toMatchObject({ status: 403 });
      await expect(set(stranger, dto)).rejects.toMatchObject({ status: 404 });
    }
    expect(await db.unreadMark.count()).toBe(0);
    await mark();
    await expect(set(stranger, { marked: false })).rejects.toMatchObject({ status: 404 });
    expect(await chats.counts(stranger)).toMatchObject({ unread: 0 });
    expect(await shown()).toEqual({ by: sara.userId, count: 0 });
  });

  it('stays its owner’s when a colleague marks the chat too, or marks it as read', async () => {
    await Promise.all([mark(sara), mark(sara)]);
    await mark(owner);
    await set(owner, { marked: false, count: 0 });
    expect(await shown()).toEqual({ by: sara.userId, count: 0 });
  });

  describe('goes with any answer', () => {
    it('written here, by whom ever, once WhatsApp took it', async () => {
      await mark();
      const message = await write(owner);
      expect((await shown()).by).toBe(sara.userId);
      await taken(message.id);
      expect(await shown()).toEqual({ by: null, count: 0 });
    });

    it('but not with one that WhatsApp refuses, only when trying again works', async () => {
      await mark();
      const { id: messageId } = await write(owner);
      await chats.markMessageFailed(messageId, { reason: 'No', canRetry: true });
      expect((await shown()).by).toBe(sara.userId);

      await chats.claimForRetry(id, messageId);
      await chats.markMessageFailed(messageId, { reason: 'No', canRetry: true });
      expect((await shown()).by).toBe(sara.userId);

      await chats.claimForRetry(id, messageId);
      expect((await shown()).by).toBe(sara.userId);
      await taken(messageId);
      expect(await shown()).toEqual({ by: null, count: 0 });
    });

    it('also when WhatsApp took it and refuses it later: then the customer waits again, without a mark', async () => {
      await mark();
      const { id: messageId } = await write(owner);
      const waId = await taken(messageId);
      expect((await chats.get(owner, id)).waitingSince).toBeNull();
      await chats.updateMessageStatus(desk, waId, 'FAILED', { reason: 'No', canRetry: true });
      expect((await shown()).by).toBeNull();
      expect((await chats.get(owner, id)).waitingSince).not.toBeNull();
      // A mark from after that is not cleared by a receipt for the same message.
      await mark();
      await chats.updateMessageStatus(desk, waId, 'DELIVERED');
      expect((await shown()).by).toBe(sara.userId);
    });

    it('but not when somebody marks the chat while the answer is on its way', async () => {
      // Without a mark before, by its owner again, removed and set again, and by a colleague.
      const between: (() => Promise<unknown>)[] = [
        () => mark(),
        () => mark(),
        () => set(sara, { marked: false }).then(() => mark()),
        () => mark(owner),
      ];
      for (const again of between) {
        const { id: messageId } = await write(owner);
        await later();
        await again();
        await taken(messageId);
        expect((await shown()).by).toBe(sara.userId);
      }
    });

    it('from two people at the same moment, as soon as one of them arrives', async () => {
      await mark();
      const [one, two] = await Promise.all([write(owner), write(sara)]);
      await Promise.all([taken(one.id), chats.markMessageFailed(two.id, { reason: 'No', canRetry: true })]);
      expect((await shown()).by).toBeNull();
      const [three, four] = await Promise.all([write(owner), write(sara)]);
      await later();
      await mark();
      await Promise.all([taken(three.id), taken(four.id)]);
      expect((await shown()).by).toBe(sara.userId);
    });

    it('or stays, when it is marked in the very moment the answer is taken', async () => {
      for (let n = 0; n < 15; n++) {
        await mark();
        const { id: messageId } = await write(owner);
        await later();
        await Promise.all([taken(messageId), mark()]);
        expect((await shown()).by).toBe(sara.userId);
      }
    });

    it('sent from the phone, unless it was before the mark', async () => {
      await mark();
      await phoneSent('An older one that arrives late', ago(MINUTE));
      expect((await shown()).by).toBe(sara.userId);
      await phoneSent('Yes, ten is fine', new Date(Date.now() + 1000));
      expect((await shown()).by).toBeNull();
    });

    it('sent from the phone while the number did not work', async () => {
      await db.unreadMark.create({ data: { conversationId: id, userId: sara.userId, createdAt: ago(5 * MINUTE) } });
      const older = (at: Date) => ({ organizationId: orgId, waMessageId: `h${++serial}`, direction: MessageDirection.OUTBOUND, type: MessageType.TEXT, text: 'Yes', timestamp: at });
      const missed = { settledAt: ago(30 * MINUTE), until: new Date() };
      await chats.recordHistory(id, [older(ago(6 * MINUTE))], missed);
      expect((await shown()).by).toBe(sara.userId);
      await chats.recordHistory(id, [older(ago(4 * MINUTE))], missed);
      expect((await shown()).by).toBeNull();
    });

    it('but not with what the phone sends by itself, or with a team note', async () => {
      await mark();
      const second = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + n * 1000);
      await receive('Hello?', second(1));
      await phoneSent('Thanks, we will be right back', second(3));
      await db.conversationNote.create({ data: { organizationId: orgId, conversationId: id, authorId: owner.userId, text: 'Who knows this?' } });
      expect(await shown()).toEqual({ by: sara.userId, count: 1 });
    });
  });

  it('leaves the chat unread when the phone greets, also when the greeting reaches us before the message', async () => {
    await mark();
    const second = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + n * 1000);
    await phoneSent('Thanks, we will be right back', second(3)); // nothing shows yet that it is no answer
    expect(await shown()).toEqual({ by: null, count: 0 });
    await receive('Hello?', second(1));
    expect((await shown()).count).toBeGreaterThan(0);
    expect(await chats.counts(owner)).toMatchObject({ unread: 1 });
    // A later greeting takes neither a mark nor the count away.
    await mark();
    await receive('Anybody?', second(20));
    await phoneSent('Thanks, we will be right back', second(22));
    expect(await shown()).toMatchObject({ by: sara.userId });
  });

  it('stays when the customer writes again and a colleague looks', async () => {
    await mark();
    await receive('Hello?');
    expect(await shown()).toEqual({ by: sara.userId, count: 1 });
    await chats.markRead(owner, id);
    expect(await shown()).toEqual({ by: sara.userId, count: 0 });
  });

  describe('when its owner cannot come back to it, anybody clears it', () => {
    const ways: [string, () => Promise<unknown>][] = [
      ['left the team', () => db.membership.delete({ where: { id: sara.membershipId } })],
      ['deleted their account', () => db.user.delete({ where: { id: sara.userId } })],
      ['lost the number', () => db.numberAssignment.deleteMany({ where: { userId: sara.userId } })],
      ['lost the chat to a colleague', () => db.conversationAssignment.create({ data: { organizationId: orgId, conversationId: id, userId: omar.userId } })],
    ];
    it.each(ways)('because they %s', async (_, leave) => {
      await mark();
      await leave();
      expect((await chats.get(owner, id)).unreadMark).toEqual({ userId: null, userName: null });
      expect(await chats.counts(owner)).toMatchObject({ unread: 1 });
      await chats.markRead(owner, id);
      expect((await chats.get(owner, id)).unreadMark).toBeNull();
    });

    it('or makes it their own', async () => {
      await mark();
      await db.membership.delete({ where: { id: sara.membershipId } });
      expect((await mark(owner)).unreadMark).toEqual({ userId: owner.userId, userName: 'Olivia' });
    });

    it('also when they still work in another workspace', async () => {
      await mark();
      await db.membership.create({ data: { organizationId: await workspace(), userId: sara.userId, role: Role.OWNER } });
      await db.membership.delete({ where: { id: sara.membershipId } });
      expect((await shown()).by).toBeNull();
      expect((await chats.get(owner, id)).unreadMark).toEqual({ userId: null, userName: null });
    });
  });

  describe('marking as read from the list', () => {
    beforeEach(async () => {
      await receive('Hello?');
      await receive('Are you there?');
    });

    it('clears the count and your own mark, and both can be undone', async () => {
      await mark();
      await set(sara, { marked: false, count: 0 });
      expect(await shown()).toEqual({ by: null, count: 0 });
      await set(sara, { marked: true, count: 2 });
      expect(await shown()).toEqual({ by: sara.userId, count: 2 });
    });

    it('keeps a mention and a chat that is new to you, which only opening shows', async () => {
      await db.conversationAssignment.create({ data: { organizationId: orgId, conversationId: id, userId: sara.userId, isNew: true } });
      const note = await db.conversationNote.create({ data: { organizationId: orgId, conversationId: id, authorId: owner.userId, text: '@Sara' } });
      await db.noteMention.create({ data: { noteId: note.id, userId: sara.userId } });
      await set(sara, { marked: false, count: 0 });
      expect(await chats.counts(sara)).toMatchObject({ unread: 0, attention: 1, mentions: [id] });
    });

    it('never brings back more than the customer wrote since the last answer', async () => {
      await set(owner, { marked: false, count: 0 });
      await receive('Still there?');
      await set(owner, { marked: false, count: 2 }); // undone a moment later
      expect(await shown()).toEqual({ by: null, count: 3 });
      await set(owner, { marked: false, count: 100_000 });
      expect((await shown()).count).toBe(4); // with the first one, from ten minutes ago
      await chats.markMessageSent((await write()).id, `s${++serial}`);
      await set(owner, { marked: false, count: 2 });
      expect((await shown()).count).toBe(0);
    });
  });

  it('goes with the chat', async () => {
    await mark();
    await db.conversation.delete({ where: { id } });
    expect(await db.unreadMark.count()).toBe(0);
  });
});
