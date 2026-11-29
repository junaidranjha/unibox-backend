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
  let conversations: jest.Mocked<Pick<ConversationsService, 'get' | 'userCanAccess'>>;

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
    prisma = {
      conversation: { findUnique: jest.fn() },
      conversationAssignment: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        findUnique: jest.fn(),
        groupBy: jest.fn(),
        create: jest.fn(),
      },
      membership: { findFirst: jest.fn(), findMany: jest.fn() },
      numberAssignment: { findMany: jest.fn(), findFirst: jest.fn() },
    };
    conversations = {
      get: jest.fn(),
      userCanAccess: jest.fn(),
    } as any;

    const module = await Test.createTestingModule({
      providers: [
        AssignmentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConversationsService, useValue: conversations },
        {
          provide: RealtimeGateway,
          useValue: { emitConversationUpdated: jest.fn() },
        },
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
    conversations.get.mockResolvedValue({ id: 'c1' } as any);

    await service.assign(owner, 'c1', 'u-agent');
    expect(prisma.conversationAssignment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId: 'c1' },
        create: expect.objectContaining({ userId: 'u-agent' }),
      }),
    );
  });

  it('agent cannot assign another user', async () => {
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
});
