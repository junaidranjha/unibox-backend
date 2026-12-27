import { ConversationStatus, MessageStatus, MessageType, Prisma, Role } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from './conversations.service';

describe('ConversationsService', () => {
  let service: ConversationsService;
  let prisma: any;
  let realtime: { emitConversationUpdated: jest.Mock };

  const agent: AuthenticatedUser = {
    userId: 'u1',
    email: 'a@x',
    organizationId: 'org1',
    role: Role.AGENT,
    membershipId: 'm1',
  };
  const conv = {
    id: 'c1',
    organizationId: 'org1',
    whatsappNumberId: 'n1',
    status: ConversationStatus.OPEN,
    unreadCount: 2,
    contact: { id: 'ct1', waId: '123' },
    assignment: { userId: 'u1', user: { name: 'A' } },
    lastMessage: null,
    labels: [],
    events: [],
    _count: { events: 0 },
    whatsappNumber: { provider: 'META', onPhoneApp: false, createdAt: new Date(0), phoneImport: null },
    notes: [],
  };

  beforeEach(() => {
    prisma = {
      $transaction: (work: any) => (typeof work === 'function' ? work(prisma) : Promise.all(work)),
      $queryRaw: jest.fn().mockResolvedValue([]),
      conversation: {
        findUnique: jest.fn().mockResolvedValue(conv),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      conversationAssignment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      message: {
        createManyAndReturn: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        deleteMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      deletedMessageId: { findFirst: jest.fn().mockResolvedValue(null) },
      earlyReaction: { findMany: jest.fn().mockResolvedValue([]) },
      noteMention: { updateMany: jest.fn() },
      unreadMark: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      reminder: { findUnique: jest.fn().mockResolvedValue(null), deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      numberAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    realtime = { emitConversationUpdated: jest.fn() };
    service = new ConversationsService(
      prisma,
      { toClientUrl: (_id: string, url: string | null) => url } as any,
      realtime as any,
    );
  });

  describe('userCanAccess', () => {
    const target = (userId?: string): any => ({
      organizationId: 'org1',
      whatsappNumberId: 'n1',
      assignment: userId ? { userId } : null,
    });

    it('limits agents to their own chats and unassigned chats on their numbers', async () => {
      expect(await service.userCanAccess(agent, target('u1'))).toBe(true);
      expect(await service.userCanAccess(agent, target())).toBe(false);
      prisma.numberAssignment.findFirst.mockResolvedValue({ id: 'na1' });
      expect(await service.userCanAccess(agent, target())).toBe(true);
      expect(await service.userCanAccess(agent, target('u2'))).toBe(false);
    });

    it('gives admins every chat in their own organization only', async () => {
      const admin = { ...agent, role: Role.ADMIN };
      expect(await service.userCanAccess(admin, target('u2'))).toBe(true);
      expect(await service.userCanAccess({ ...admin, organizationId: 'org2' }, target())).toBe(
        false,
      );
    });
  });

  describe('recordInboundMessage', () => {
    const params = {
      conversationId: 'c1',
      organizationId: 'org1',
      waMessageId: 'wa1',
      type: MessageType.TEXT,
      text: 'hi',
      timestamp: new Date(),
    };

    it('updates the conversation when the message is new', async () => {
      const message = { id: 'm1', type: MessageType.TEXT, createdAt: new Date() };
      prisma.message.createManyAndReturn.mockResolvedValue([message]);
      expect(await service.recordInboundMessage(params)).toEqual({ message, created: true });
      expect(prisma.message.createManyAndReturn.mock.calls[0][0].skipDuplicates).toBe(true);
      expect(prisma.conversation.update).toHaveBeenCalledTimes(1);
    });

    it('returns the stored message without side effects for a duplicate', async () => {
      const message = { id: 'm1' };
      prisma.message.createManyAndReturn.mockResolvedValue([]);
      prisma.message.findUniqueOrThrow.mockResolvedValue(message);
      expect(await service.recordInboundMessage(params)).toEqual({ message, created: false });
      expect(prisma.message.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { conversationId_waMessageId: { conversationId: 'c1', waMessageId: 'wa1' } },
      });
      expect(prisma.conversation.update).not.toHaveBeenCalled();
    });
  });

  describe('updateMessageStatus', () => {
    /** One stored message on number n1, matched the way the database would. */
    const store = (status: MessageStatus): { status: MessageStatus } => {
      const row = { id: 'm1', conversationId: 'c1', waMessageId: 'wa1', status };
      const allowed = (where: any): boolean => where.status.in.includes(row.status);
      prisma.message.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.waMessageId === 'wa1' &&
            where.conversation.whatsappNumberId === 'n1' &&
            allowed(where)
            ? { id: row.id, status: row.status }
            : null,
        ),
      );
      prisma.message.updateMany.mockImplementation(({ where, data }: any) => {
        if (!allowed(where)) return Promise.resolve({ count: 0 });
        Object.assign(row, data);
        return Promise.resolve({ count: 1 });
      });
      prisma.message.findUnique.mockImplementation(() => Promise.resolve({ ...row }));
      return row;
    };

    it.each([
      ['PENDING', 'SENT'],
      ['SENT', 'DELIVERED'],
      ['SENT', 'READ'],
      ['DELIVERED', 'READ'],
      ['SENT', 'FAILED'],
      ['FAILED', 'DELIVERED'],
    ] as [MessageStatus, MessageStatus][])('moves %s to %s', async (from, to) => {
      const row = store(from);
      expect((await service.updateMessageStatus('n1', 'wa1', to))?.status).toBe(to);
      expect(row.status).toBe(to);
    });

    it.each([
      ['READ', 'DELIVERED'],
      ['READ', 'READ'],
      ['READ', 'FAILED'],
      ['DELIVERED', 'SENT'],
      ['DELIVERED', 'FAILED'],
      ['FAILED', 'SENT'],
    ] as [MessageStatus, MessageStatus][])('keeps %s when %s arrives', async (from, to) => {
      const row = store(from);
      expect(await service.updateMessageStatus('n1', 'wa1', to)).toBeNull();
      expect(row.status).toBe(from);
    });

    it("ignores another number's message", async () => {
      const row = store(MessageStatus.SENT);
      expect(await service.updateMessageStatus('n2', 'wa1', MessageStatus.READ)).toBeNull();
      expect(row.status).toBe(MessageStatus.SENT);
    });

    it('returns null when another worker got there first', async () => {
      store(MessageStatus.SENT);
      prisma.message.updateMany.mockResolvedValue({ count: 0 });
      expect(await service.updateMessageStatus('n1', 'wa1', MessageStatus.READ)).toBeNull();
    });

    it('lets database errors through so the job is retried', async () => {
      prisma.message.findFirst.mockRejectedValue(new Error('db down'));
      await expect(
        service.updateMessageStatus('n1', 'wa1', MessageStatus.READ),
      ).rejects.toThrow('db down');
    });
  });

  describe('live updates', () => {
    it('emits after a status change', async () => {
      await service.updateStatus(agent, 'c1', ConversationStatus.RESOLVED);
      expect(realtime.emitConversationUpdated).toHaveBeenCalledWith(
        'org1',
        'n1',
        expect.objectContaining({ id: 'c1' }),
      );
    });

    it('emits after mark-read only when something was unread or new', async () => {
      await service.markRead(agent, 'c1');
      expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(1);
      prisma.conversation.updateMany.mockResolvedValue({ count: 0 });
      await service.markRead(agent, 'c1');
      expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(1);
      prisma.conversationAssignment.updateMany.mockResolvedValueOnce({ count: 1 }); // it was new to them
      await service.markRead(agent, 'c1');
      expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(2);
    });
  });

  describe('refreshWaiting', () => {
    const at = (minute: number): Date => new Date(Date.UTC(2026, 0, 1, 12, minute));
    const customer = (minute: number, type: MessageType = MessageType.TEXT) => ({
      type,
      metadata: {},
      createdAt: at(minute),
    });
    /** Runs it on a chat and returns the stored waiting time, or 'unchanged'. */
    const waiting = async (over: object, reply: Date | null, inbound: object[]) => {
      prisma.conversation.findUnique.mockResolvedValue({
        status: ConversationStatus.OPEN,
        handledUntil: null,
        waitingSince: null,
        ...over,
      });
      prisma.message.findFirst.mockResolvedValue(reply && { createdAt: reply });
      // The database applies the time limit; do the same here.
      prisma.message.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(inbound.filter((m: any) => m.createdAt > where.createdAt.gt)),
      );
      prisma.conversation.update.mockClear();
      await service.refreshWaiting('c1');
      const [call] = prisma.conversation.update.mock.calls;
      return call ? call[0].data.waitingSince : 'unchanged';
    };

    it('counts from the first unanswered message', async () => {
      expect(await waiting({}, at(5), [customer(1), customer(10), customer(20)])).toEqual(at(10));
    });

    it('stops when we reply, and when the chat is resolved', async () => {
      const since = { waitingSince: at(10) };
      expect(await waiting(since, at(30), [customer(10)])).toBeNull();
      const resolved = { ...since, status: ConversationStatus.RESOLVED };
      expect(await waiting(resolved, null, [customer(10)])).toBeNull();
    });

    it('ignores messages handled before, such as imported history', async () => {
      const over = { handledUntil: at(15) };
      expect(await waiting(over, null, [customer(10)])).toBe('unchanged');
      expect(await waiting(over, null, [customer(10), customer(16)])).toEqual(at(16));
    });

    it('does not wait for system notices', async () => {
      expect(await waiting({}, null, [customer(1, MessageType.SYSTEM)])).toBe('unchanged');
    });
  });

  describe('sending', () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
    });

    it('returns the first message when a request is repeated', async () => {
      prisma.message.create.mockRejectedValue(duplicate);
      prisma.message.findUnique.mockResolvedValue({ id: 'first' });
      const params = { conversationId: 'c1', organizationId: 'org1', sentByUserId: 'u1', text: 'hi' };
      expect(await service.recordOutboundPlaceholder({ ...params, clientId: 'abcdefgh' })).toEqual({
        message: { id: 'first' },
        created: false,
      });
      await expect(service.recordOutboundPlaceholder(params)).rejects.toBe(duplicate);
    });

    it('takes a message for another try only while a refusal is certain', async () => {
      prisma.message.updateMany.mockResolvedValue({ count: 0 });
      expect(await service.claimForRetry('c1', 'm1')).toBeNull();
      expect(prisma.message.updateMany.mock.calls[0][0].where).toMatchObject({
        conversationId: 'c1',
        status: MessageStatus.FAILED,
        canRetry: true,
      });
    });

    it('shows a send that was interrupted as not confirmed, without a retry', async () => {
      const message = (createdAt: Date): any => ({ status: MessageStatus.PENDING, type: 'TEXT', createdAt });
      const old = await service.messageToDto(message(new Date(Date.now() - 10 * 60_000)));
      expect(old.status).toBe(MessageStatus.FAILED);
      expect(old.errorMessage).toMatch(/could not confirm/);
      expect(old.canRetry).toBeFalsy();
      expect((await service.messageToDto(message(new Date()))).status).toBe(MessageStatus.PENDING);
    });
  });

  describe('recordSentElsewhere', () => {
    const params = {
      conversationId: 'c1',
      organizationId: 'org1',
      waMessageId: 'wa9',
      type: MessageType.TEXT,
      text: 'yes',
      timestamp: new Date(),
    };

    it('ignores a message we already have', async () => {
      prisma.message.findFirst.mockResolvedValue({ id: 'm1' });
      expect(await service.recordSentElsewhere(params)).toBeNull();
      expect(prisma.message.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('confirms our own send whose result was unknown', async () => {
      const own = { id: 'm1', conversationId: 'c1', status: MessageStatus.FAILED };
      prisma.message.findFirst.mockResolvedValueOnce(null);
      prisma.message.findMany.mockResolvedValue([
        { id: 'm1', status: MessageStatus.FAILED, createdAt: new Date() },
      ]);
      prisma.message.update.mockResolvedValue(own);
      expect(await service.recordSentElsewhere(params)).toMatchObject({
        message: { id: 'm1', status: MessageStatus.SENT },
        created: false,
      });
      expect(prisma.message.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('stores a message written on the phone without a sender', async () => {
      prisma.message.createManyAndReturn.mockResolvedValue([{ id: 'm9' }]);
      expect(await service.recordSentElsewhere(params)).toMatchObject({ created: true });
      const [row] = prisma.message.createManyAndReturn.mock.calls[0][0].data;
      expect(row).toMatchObject({ direction: 'OUTBOUND', status: 'SENT', createdAt: params.timestamp });
      expect(row.sentByUserId).toBeUndefined();
    });
  });
});
