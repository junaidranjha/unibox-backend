import { ConversationStatus, MessageStatus, MessageType, Role } from '@prisma/client';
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
  };

  beforeEach(() => {
    prisma = {
      $transaction: (fn: any) => fn(prisma),
      conversation: {
        findUnique: jest.fn().mockResolvedValue(conv),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      message: {
        createManyAndReturn: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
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
    };

    it('updates the conversation when the message is new', async () => {
      const message = { id: 'm1', createdAt: new Date() };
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
      const row = { id: 'm1', waMessageId: 'wa1', status };
      const allowed = (where: any): boolean => where.status.in.includes(row.status);
      prisma.message.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.waMessageId === 'wa1' &&
            where.conversation.whatsappNumberId === 'n1' &&
            allowed(where)
            ? { id: row.id }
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

    it('emits after mark-read only when something was unread', async () => {
      await service.markRead(agent, 'c1');
      expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(1);
      prisma.conversation.updateMany.mockResolvedValue({ count: 0 });
      await service.markRead(agent, 'c1');
      expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(1);
    });
  });
});
