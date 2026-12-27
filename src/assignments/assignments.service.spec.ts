import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { AssignmentsService } from './assignments.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';

describe('AssignmentsService', () => {
  let service: AssignmentsService;
  let prisma: any;
  const live = { emitConversationAssigned: jest.fn() };
  let conversations: jest.Mocked<Pick<ConversationsService, 'publish' | 'userCanAccess' | 'joinIfWaiting'>>;

  const owner: AuthenticatedUser = {
    userId: 'u-owner',
    email: 'o@x',
    organizationId: 'org1',
    role: Role.OWNER,
    membershipId: 'm1',
  };
  const agent: AuthenticatedUser = {
    userId: 'u-agent',
    email: 'a@x',
    organizationId: 'org1',
    role: Role.AGENT,
    membershipId: 'm2',
  };

  beforeEach(async () => {
    live.emitConversationAssigned.mockClear();
    prisma = {
      conversation: { findUnique: jest.fn() },
      conversationAssignment: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        findUnique: jest.fn(),
        groupBy: jest.fn(),
        createMany: jest.fn(),
        updateMany: jest.fn(),
      },
      membership: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ name: 'Giver' }) },
      numberAssignment: { findMany: jest.fn(), findFirst: jest.fn() },
      reminder: { deleteMany: jest.fn() },
    };
    conversations = {
      publish: jest.fn().mockResolvedValue({ id: 'c1' }),
      joinIfWaiting: jest.fn().mockImplementation((_org: string, id: string) => Promise.resolve(id)),
      userCanAccess: jest.fn(),
    };

    const module = await Test.createTestingModule({
      providers: [
        AssignmentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConversationsService, useValue: conversations },
        { provide: RealtimeGateway, useValue: live },
      ],
    }).compile();
    service = module.get(AssignmentsService);
  });

  it('owner can assign any user', async () => {
    prisma.conversation.findUnique.mockResolvedValue({
      id: 'c1',
      organizationId: 'org1',
      whatsappNumberId: 'n1',
    });
    prisma.membership.findFirst.mockResolvedValue({ id: 'm2', userId: 'u-agent' });
    prisma.conversationAssignment.upsert.mockResolvedValue({});

    await service.assign(owner, 'c1', 'u-agent');
    expect(prisma.conversationAssignment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId: 'c1' },
        create: expect.objectContaining({ userId: 'u-agent' }),
      }),
    );
    expect(live.emitConversationAssigned).toHaveBeenCalledWith('org1', 'u-agent', {
      conversation: { id: 'c1' },
      assignedByName: 'Giver',
    });

    // The same person again, or oneself, is no news to anyone.
    live.emitConversationAssigned.mockClear();
    prisma.conversationAssignment.findUnique.mockResolvedValue({ userId: 'u-agent' });
    await service.assign(owner, 'c1', 'u-agent');
    await service.assign(owner, 'c1', owner.userId);
    expect(live.emitConversationAssigned).not.toHaveBeenCalled();
  });

  it('agent cannot hand over a chat without permission', async () => {
    prisma.conversation.findUnique.mockResolvedValue({
      id: 'c1',
      organizationId: 'org1',
      whatsappNumberId: 'n1',
    });
    await expect(service.assign(agent, 'c1', 'u-other')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('round-robin picks the user with fewest conversations', async () => {
    prisma.numberAssignment.findMany.mockResolvedValue([
      { userId: 'u-a' },
      { userId: 'u-b' },
      { userId: 'u-c' },
    ]);
    prisma.conversationAssignment.groupBy.mockResolvedValue([
      { userId: 'u-a', _count: { userId: 5 } },
      { userId: 'u-b', _count: { userId: 1 } },
      { userId: 'u-c', _count: { userId: 3 } },
    ]);
    const picked = await service.pickRoundRobin('org1', 'n1');
    expect(picked).toBe('u-b');
  });

  it('round-robin falls back to admins when no number assignees', async () => {
    prisma.numberAssignment.findMany.mockResolvedValue([]);
    prisma.membership.findMany.mockResolvedValue([{ userId: 'u-owner' }]);
    prisma.conversationAssignment.groupBy.mockResolvedValue([]);
    const picked = await service.pickRoundRobin('org1', 'n1');
    expect(picked).toBe('u-owner');
  });

  it('round-robin skips number assignees who are no longer members', async () => {
    const rows = [
      { userId: 'u-removed', memberOf: ['org2'] },
      { userId: 'u-current', memberOf: ['org1'] },
    ];
    prisma.numberAssignment.findMany.mockImplementation(async ({ where }: any) => {
      const org = where.user?.memberships?.some?.organizationId;
      return rows.filter((r) => !org || r.memberOf.includes(org));
    });
    // The removed user has the fewest chats, so would win if considered.
    prisma.conversationAssignment.groupBy.mockResolvedValue([
      { userId: 'u-current', _count: { userId: 5 } },
    ]);
    expect(await service.pickRoundRobin('org1', 'n1')).toBe('u-current');
  });

  describe('agent claim', () => {
    beforeEach(() => {
      prisma.conversation.findUnique.mockResolvedValue({
        id: 'c1',
        organizationId: 'org1',
        whatsappNumberId: 'n1',
      });
      conversations.userCanAccess.mockResolvedValue(true);
    });

    it('is refused when a colleague holds the conversation', async () => {
      prisma.conversationAssignment.findUnique.mockResolvedValue({ userId: 'u-other' });
      await expect(service.assign(agent, 'c1', agent.userId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.conversationAssignment.upsert).not.toHaveBeenCalled();
      expect(prisma.conversationAssignment.createMany).not.toHaveBeenCalled();
      expect(prisma.conversationAssignment.updateMany).not.toHaveBeenCalled();
    });

    it('takes an unassigned conversation', async () => {
      prisma.conversationAssignment.findUnique.mockResolvedValue(null);
      prisma.conversationAssignment.createMany.mockResolvedValue({ count: 1 });
      await expect(service.assign(agent, 'c1', agent.userId)).resolves.toEqual({ id: 'c1' });
      expect(conversations.publish).toHaveBeenCalledTimes(1);
    });

    it('is refused when the agent is not on the number', async () => {
      prisma.conversationAssignment.findUnique.mockResolvedValue(null);
      conversations.userCanAccess.mockResolvedValue(false);
      await expect(service.assign(agent, 'c1', agent.userId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.conversationAssignment.createMany).not.toHaveBeenCalled();
    });

    it('is refused when a colleague claims first', async () => {
      prisma.conversationAssignment.findUnique.mockResolvedValue(null);
      prisma.conversationAssignment.createMany.mockResolvedValue({ count: 0 });
      prisma.conversationAssignment.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.assign(agent, 'c1', agent.userId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.conversationAssignment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { conversationId: 'c1', userId: agent.userId } }),
      );
      expect(conversations.publish).not.toHaveBeenCalled();
    });

    it('can be repeated on their own conversation', async () => {
      prisma.conversationAssignment.findUnique.mockResolvedValue({ userId: agent.userId });
      prisma.conversationAssignment.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.assign(agent, 'c1', agent.userId)).resolves.toEqual({ id: 'c1' });
      expect(prisma.conversationAssignment.createMany).not.toHaveBeenCalled();
    });
  });

  describe('agent unassign', () => {
    beforeEach(() => {
      prisma.conversation.findUnique.mockResolvedValue({
        id: 'c1',
        organizationId: 'org1',
        whatsappNumberId: 'n1',
      });
    });

    it('succeeds even when the agent can no longer see the conversation', async () => {
      conversations.userCanAccess.mockResolvedValue(false);
      prisma.conversationAssignment.deleteMany.mockResolvedValue({ count: 1 });
      await expect(service.unassign(agent, 'c1')).resolves.toEqual({ id: 'c1' });
      expect(conversations.publish).toHaveBeenCalledTimes(1);
    });

    it("is refused for a colleague's conversation", async () => {
      prisma.conversationAssignment.deleteMany.mockResolvedValue({ count: 0 });
      await expect(service.unassign(agent, 'c1')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.conversationAssignment.deleteMany).toHaveBeenCalledWith({
        where: { conversationId: 'c1', userId: agent.userId },
      });
    });
  });
});
