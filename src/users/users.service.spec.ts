import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { EmailAddressService } from 'src/auth/email-address.service';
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
    membership: { deleteMany: jest.fn() },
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
        { provide: EmailAddressService, useValue: {} },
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
    expect(prisma.tx.membership.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', userId: 'u-agent' },
    });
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
    expect(prisma.tx.invite.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', invitedById: 'u-agent', status: 'PENDING' },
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

describe('UsersService permissions', () => {
  const admin = {
    userId: 'u-admin',
    email: 'admin@x',
    organizationId: 'org1',
    role: Role.ADMIN,
    membershipId: 'm-admin',
  };
  const agent = { id: 'm1', organizationId: 'org1', userId: 'u1', role: Role.AGENT };
  const user = { email: 'a@x', name: 'Agent', avatarUrl: null };
  const setUp = (found: object | null) => {
    const membership = {
      findUnique: jest.fn().mockResolvedValue(found),
      update: jest.fn(({ data }) => Promise.resolve({ ...found, ...data, user })),
    };
    const invite = { updateMany: jest.fn() };
    const prisma = { membership, $transaction: (run: (tx: object) => unknown) => run({ membership, invite }) };
    const service = new UsersService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    return { service, membership, invite };
  };

  it('lets a manager allow an agent to hand over chats', async () => {
    const { service } = setUp(agent);
    expect(await service.updatePermissions(admin, 'm1', { canHandOver: true })).toMatchObject({
      id: 'm1',
      canHandOver: true,
    });
  });

  it('refuses other organizations and people who are not agents', async () => {
    for (const found of [null, { ...agent, organizationId: 'org2' }, { ...agent, role: Role.ADMIN }]) {
      const { service, membership } = setUp(found);
      await expect(service.updatePermissions(admin, 'm1', { canHandOver: true })).rejects.toThrow();
      expect(membership.update).not.toHaveBeenCalled();
    }
  });

  it('cancels the open invites of an admin who becomes an agent, but not the other way round', async () => {
    const demoted = setUp({ ...agent, role: Role.ADMIN });
    await demoted.service.updateRole(admin, 'm1', { role: Role.AGENT });
    expect(demoted.invite.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', invitedById: 'u1', status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    const promoted = setUp(agent);
    await promoted.service.updateRole(admin, 'm1', { role: Role.ADMIN });
    expect(promoted.invite.updateMany).not.toHaveBeenCalled();
  });

  it('takes the permission back when the role changes', async () => {
    const { service } = setUp({ ...agent, canHandOver: true });
    expect(await service.updateRole(admin, 'm1', { role: Role.ADMIN })).toMatchObject({
      role: Role.ADMIN,
      canHandOver: false,
    });
  });
});
