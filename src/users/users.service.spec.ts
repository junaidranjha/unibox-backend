import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { UsersService } from './users.service';
import { AuthService } from 'src/auth/auth.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';

interface AssignmentRow {
  organizationId: string;
  userId: string;
}

const table = (rows: AssignmentRow[]) => {
  const state = { rows };
  return {
    state,
    deleteMany: jest.fn(async ({ where }: { where: Partial<AssignmentRow> }) => {
      const before = state.rows.length;
      state.rows = state.rows.filter(
        (r) =>
          (where.organizationId !== undefined && r.organizationId !== where.organizationId) ||
          (where.userId !== undefined && r.userId !== where.userId),
      );
      return { count: before - state.rows.length };
    }),
  };
};

const seedRows = (): AssignmentRow[] => [
  { organizationId: 'org1', userId: 'u-agent' },
  { organizationId: 'org1', userId: 'u-other' },
  { organizationId: 'org2', userId: 'u-agent' },
];

const mkPrisma = () => {
  const tx = {
    membership: { delete: jest.fn() },
    numberAssignment: table(seedRows()),
    conversationAssignment: table(seedRows()),
    invite: { updateMany: jest.fn() },
  };
  return {
    tx,
    membership: { findUnique: jest.fn() },
    $transaction: jest.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
  };
};

describe('UsersService.removeMember', () => {
  let service: UsersService;
  let prisma: ReturnType<typeof mkPrisma>;
  let sessionEvents: { revoke: jest.Mock };

  const admin: AuthenticatedUser = {
    userId: 'u-admin',
    email: 'admin@x',
    organizationId: 'org1',
    role: Role.ADMIN,
    membershipId: 'm-admin',
  };
  const member = { id: 'm1', organizationId: 'org1', userId: 'u-agent', role: Role.AGENT as Role, user: { email: 'agent@x' } };

  beforeEach(async () => {
    prisma = mkPrisma();
    sessionEvents = { revoke: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuthService, useValue: {} },
        { provide: ConfigService, useValue: {} },
        { provide: SessionEventsService, useValue: sessionEvents },
      ],
    }).compile();
    service = module.get(UsersService);
  });

  it("clears only this organization's assignments for that user", async () => {
    prisma.membership.findUnique.mockResolvedValue(member);
    await service.removeMember(admin, 'm1');

    const remaining = [
      { organizationId: 'org1', userId: 'u-other' },
      { organizationId: 'org2', userId: 'u-agent' },
    ];
    expect(prisma.tx.membership.delete).toHaveBeenCalledWith({ where: { id: 'm1' } });
    expect(prisma.tx.numberAssignment.state.rows).toEqual(remaining);
    expect(prisma.tx.conversationAssignment.state.rows).toEqual(remaining);
  });

  it('cancels open invites, so an old link cannot let the person back in', async () => {
    prisma.membership.findUnique.mockResolvedValue(member);
    await service.removeMember(admin, 'm1');
    expect(prisma.tx.invite.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', email: 'agent@x', status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
  });

  it('ends live sessions in this organization only after the removal commits', async () => {
    prisma.membership.findUnique.mockResolvedValue(member);
    prisma.$transaction.mockImplementation(async (cb) => {
      const result = await cb(prisma.tx);
      expect(sessionEvents.revoke).not.toHaveBeenCalled();
      return result;
    });
    await service.removeMember(admin, 'm1');
    expect(sessionEvents.revoke).toHaveBeenCalledWith({
      userId: 'u-agent',
      organizationId: 'org1',
    });
  });

  it('does not end sessions when the removal fails', async () => {
    prisma.membership.findUnique.mockResolvedValue(member);
    prisma.$transaction.mockRejectedValue(new Error('db down'));
    await expect(service.removeMember(admin, 'm1')).rejects.toThrow('db down');
    expect(sessionEvents.revoke).not.toHaveBeenCalled();
  });

  it('refuses the OWNER and members of other organizations', async () => {
    prisma.membership.findUnique.mockResolvedValueOnce({ ...member, role: Role.OWNER });
    await expect(service.removeMember(admin, 'm1')).rejects.toBeInstanceOf(ForbiddenException);
    prisma.membership.findUnique.mockResolvedValueOnce({ ...member, organizationId: 'org2' });
    await expect(service.removeMember(admin, 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
