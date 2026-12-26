import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InviteStatus, Role, type Membership, type User } from '@prisma/client';
import { DELETE_TX, retryDeadlock } from 'src/prisma/delete-transaction';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailAddressService } from 'src/auth/email-address.service';
import { AuthService, cancelInvites } from 'src/auth/auth.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { Env } from 'src/config/env.schema';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { closeAccount, leaveWorkspace, lockUser } from './close-account';
import type {
  CreatedInviteDto,
  InviteDto,
  InviteMemberDto,
  MeDto,
  MemberDto,
  UpdateMemberPermissionsDto,
  UpdateMemberRoleDto,
  UpdateProfileDto,
} from './dto/user.dto';

const ACTIVE_EVERY_MS = 45_000;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessionEvents: SessionEventsService,
    private readonly addresses: EmailAddressService,
  ) {}

  async listMembers(organizationId: string): Promise<MemberDto[]> {
    const memberships = await this.prisma.membership.findMany({
      where: { organizationId },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    return memberships.map(toMember);
  }

  async getMe(user: AuthenticatedUser): Promise<MeDto> {
    const membership = await this.prisma.membership.findUnique({
      where: { id: user.membershipId },
      include: { user: true },
    });
    if (!membership) throw new NotFoundException('Membership not found');
    return { ...toMember(membership), ...(await this.addresses.status(user.userId)) };
  }

  /** They clicked or typed just now. Every device and tab reports it, so not each one is written down. */
  async noteActivity({ membershipId }: AuthenticatedUser, timeZone?: string): Promise<void> {
    await this.prisma.membership.updateMany({
      where: {
        id: membershipId,
        OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: new Date(Date.now() - ACTIVE_EVERY_MS) } }],
      },
      data: { lastActiveAt: new Date(), ...(timeZone && isTimeZone(timeZone) ? { timeZone } : {}) },
    });
  }

  async updateProfile(user: AuthenticatedUser, dto: UpdateProfileDto): Promise<MeDto> {
    await this.prisma.user.update({
      where: { id: user.userId },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.avatarUrl !== undefined ? { avatarUrl: dto.avatarUrl } : {}),
      },
    });
    return this.getMe(user);
  }

  async invite(
    actor: AuthenticatedUser,
    dto: InviteMemberDto,
  ): Promise<CreatedInviteDto> {
    if (dto.role === Role.OWNER) throw new BadRequestException('Cannot invite another OWNER');
    const { token, expiresAt, email, role } = await this.auth.createInvite({
      organizationId: actor.organizationId,
      invitedById: actor.userId,
      email: dto.email,
      role: dto.role,
    });
    const invite = await this.prisma.invite.findFirstOrThrow({
      where: { organizationId: actor.organizationId, email, status: InviteStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    return {
      id: invite.id,
      email,
      role,
      status: invite.status,
      expiresAt,
      createdAt: invite.createdAt,
      token,
      acceptUrl: `${frontendUrl}/accept-invite?token=${encodeURIComponent(token)}`,
    };
  }

  async listInvites(organizationId: string): Promise<InviteDto[]> {
    const invites = await this.prisma.invite.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
    return invites.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      status: i.status,
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
    }));
  }

  async revokeInvite(organizationId: string, inviteId: string): Promise<void> {
    const invite = await this.prisma.invite.findUnique({ where: { id: inviteId } });
    if (!invite || invite.organizationId !== organizationId) throw new NotFoundException();
    if (invite.status !== InviteStatus.PENDING) throw new BadRequestException('Invite not pending');
    await this.prisma.invite.update({
      where: { id: inviteId },
      data: { status: InviteStatus.REVOKED },
    });
  }

  async updateRole(
    actor: AuthenticatedUser,
    membershipId: string,
    dto: UpdateMemberRoleDto,
  ): Promise<MemberDto> {
    const membership = await this.prisma.membership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.organizationId !== actor.organizationId) {
      throw new NotFoundException();
    }
    if (membership.role === Role.OWNER) throw new ForbiddenException('Cannot change the OWNER role');
    if (dto.role === Role.OWNER) throw new ForbiddenException('Only one OWNER allowed');

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.membership.update({
        where: { id: membershipId },
        // Someone who becomes an agent again starts without extra permissions.
        data: { role: dto.role, canHandOver: false },
        include: { user: true },
      });
      // Agents may not invite, so what they sent as an admin must not let anyone in either.
      if (dto.role === Role.AGENT) {
        await cancelInvites(tx, actor.organizationId, { invitedById: membership.userId });
      }
      return toMember(updated);
    });
  }

  /** What an agent may do beyond the usual. Owners and admins need no permissions. */
  async updatePermissions(
    actor: AuthenticatedUser,
    membershipId: string,
    dto: UpdateMemberPermissionsDto,
  ): Promise<MemberDto> {
    const membership = await this.prisma.membership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.organizationId !== actor.organizationId) {
      throw new NotFoundException();
    }
    if (membership.role !== Role.AGENT) {
      throw new BadRequestException('Owners and admins can always hand over chats');
    }
    const updated = await this.prisma.membership.update({
      where: { id: membershipId },
      data: { canHandOver: dto.canHandOver },
      include: { user: true },
    });
    return toMember(updated);
  }

  async removeMember(actor: AuthenticatedUser, membershipId: string): Promise<void> {
    const membership = await this.prisma.membership.findUnique({
      where: { id: membershipId },
      include: { user: { select: { email: true } } },
    });
    if (!membership || membership.organizationId !== actor.organizationId) {
      throw new NotFoundException();
    }
    if (membership.role === Role.OWNER) throw new ForbiddenException('Cannot remove the OWNER');
    if (membership.userId === actor.userId) throw new BadRequestException('Use leave endpoint');

    // The user may belong to other organizations, so only this one's assignments are cleared.
    const scope = { organizationId: actor.organizationId, userId: membership.userId };
    await this.prisma.$transaction(async (tx) => {
      await leaveWorkspace(tx, { ...scope, email: membership.user.email });
    });
    this.sessionEvents.revoke(scope);
  }

  /** Deletes the person's account and takes them out of every workspace. Owners delete the workspace. */
  async deleteMe(user: AuthenticatedUser, password: string, ip: string): Promise<void> {
    await this.auth.confirmPassword(user, password, ip);
    await retryDeadlock(() =>
      this.prisma.$transaction(async (tx) => {
        await lockUser(tx, user.userId); // before looking, or they could join another workspace meanwhile
        const memberships = await tx.membership.findMany({
          where: { userId: user.userId },
          select: { organizationId: true, role: true, organization: { select: { name: true } } },
        });
        const owned = memberships.find((m) => m.role === Role.OWNER);
        if (owned) {
          throw new ConflictException(
            `You own the workspace "${owned.organization.name}". Sign in to it and delete it first.`,
          );
        }
        const organizationIds = memberships.map((m) => m.organizationId);
        for (const organizationId of organizationIds) {
          await leaveWorkspace(tx, { organizationId, userId: user.userId, email: user.email });
        }
        await tx.invite.deleteMany({
          where: { organizationId: { in: organizationIds }, email: user.email },
        });
        await closeAccount(tx, user.userId);
      }, DELETE_TX),
    );
    this.sessionEvents.revoke({ userId: user.userId });
  }
}

/** Browsers can know names that this server does not. Times are then shown in UTC. */
function isTimeZone(name: string): boolean {
  try {
    return !!new Intl.DateTimeFormat('en', { timeZone: name });
  } catch {
    return false;
  }
}

const toMember = (m: Membership & { user: User }): MemberDto => ({
  id: m.id,
  userId: m.userId,
  email: m.user.email,
  name: m.user.name,
  avatarUrl: m.user.avatarUrl,
  role: m.role,
  canHandOver: m.canHandOver,
  createdAt: m.createdAt,
});
