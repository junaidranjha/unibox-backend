import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { randomBytes, createHash } from 'node:crypto';
import { InviteStatus, Prisma, Role, type Membership, type User } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { Env } from 'src/config/env.schema';
import { KNOWN_PLACE_MS, passwordLimits, placeOf, signupLimits } from './auth-limits';
import type { JwtAccessPayload } from './strategies/jwt.strategy';
import type {
  AcceptInviteDto,
  AuthResponseDto,
  InvitePreviewDto,
  LoginDto,
  SignupDto,
} from './dto/auth.dto';
import { APP_NAME } from 'src/common/brand';

/** For long random tokens only, never for passwords. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** The app tells people by the code, because this ends their session. */
const WORKSPACE_DELETED = {
  statusCode: 401,
  error: 'Unauthorized',
  code: 'WORKSPACE_DELETED',
  message: 'This workspace was deleted by its owner.',
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private unusableHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessionEvents: SessionEventsService,
    private readonly limits: RateLimitService,
  ) {}

  async signup(dto: SignupDto, ip: string): Promise<AuthResponseDto> {
    await this.limits.hit(signupLimits(ip));
    // Before anything is looked up, so the answer does not show which emails exist.
    if (!this.isSignupOpen()) {
      throw new ForbiddenException(`${APP_NAME} is not open yet. If you were invited, use the link you were sent.`);
    }
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
      include: { memberships: { select: { id: true }, take: 1 } },
    });
    // Someone removed from their last workspace may start their own, with their own password.
    const mayStartOver =
      existing?.memberships.length === 0 &&
      (await this.passwordMatches(existing.email, existing.passwordHash, dto.password, ip));
    if (existing && !mayStartOver) throw new ConflictException('Email already registered');

    const passwordHash = existing?.passwordHash ?? (await argon2.hash(dto.password));
    const orgName = (dto.organizationName ?? `${dto.name}'s Workspace`).trim();
    const slug = await this.uniqueSlug(orgName);

    const { user, membership, organization } = await this.prisma.$transaction(async (tx) => {
      if (existing) await this.holdAccount(tx, existing);
      const organization = await tx.organization.create({
        data: { name: orgName, slug },
      });
      const user =
        existing ??
        (await this.createUser(tx, {
          email: dto.email.toLowerCase(),
          passwordHash,
          name: dto.name.trim(),
        }));
      const membership = await tx.membership.create({
        data: { organizationId: organization.id, userId: user.id, role: Role.OWNER },
      });
      return { user, membership, organization };
    });

    await this.limits.remember(placeOf(user.email, ip), KNOWN_PLACE_MS);
    return this.buildAuthResponse(user, membership, organization.name);
  }

  async login(dto: LoginDto, ip: string): Promise<AuthResponseDto> {
    const email = dto.email.toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: { memberships: { include: { organization: true }, orderBy: { createdAt: 'asc' } } },
    });
    const ok = await this.passwordMatches(email, user?.passwordHash, dto.password, ip);
    if (!user || !ok) throw new UnauthorizedException('Invalid credentials');

    const membership = user.memberships[0];
    if (!membership) {
      throw new ForbiddenException(
        this.isSignupOpen()
          ? 'You no longer belong to a workspace. Ask for a new invite, or create a workspace with this email and password.'
          : 'You no longer belong to a workspace. Ask for a new invite.',
      );
    }
    return this.buildAuthResponse(user, membership, membership.organization.name);
  }

  private isSignupOpen(): boolean {
    return this.config.get('PUBLIC_SIGNUP_ENABLED', { infer: true });
  }

  /**
   * Ask for the password again before something that cannot be undone. A wrong one is a 400, because
   * the app takes a 401 for an expired session.
   */
  async confirmPassword(user: { userId: string; email: string }, password: string, ip: string): Promise<void> {
    const account = await this.prisma.user.findUnique({
      where: { id: user.userId },
      select: { passwordHash: true },
    });
    if (!account) throw new UnauthorizedException('Invalid session'); // just deleted by another request
    if (!(await this.passwordMatches(user.email, account.passwordHash, password, ip))) {
      throw new BadRequestException('That password is not right. Nothing was deleted.');
    }
  }

  /**
   * The only place that checks a password, so every way to guess one counts towards the same limits.
   * Without an account it takes just as long, so the answer time does not show which emails exist.
   */
  private async passwordMatches(
    email: string,
    passwordHash: string | undefined,
    password: string,
    ip: string,
  ): Promise<boolean> {
    const place = placeOf(email, ip);
    const limits = passwordLimits(email, ip, await this.limits.isRemembered(place));
    await this.limits.hit(limits);
    this.unusableHash ??= argon2.hash(randomBytes(32));
    const matches = await argon2.verify(passwordHash ?? (await this.unusableHash), password);
    if (!passwordHash || !matches) return false;
    await this.limits.refund(limits);
    await this.limits.remember(place, KNOWN_PLACE_MS);
    return true;
  }

  async refresh(refreshToken: string): Promise<AuthResponseDto> {
    let payload: JwtAccessPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtAccessPayload>(refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: { memberships: { where: { id: payload.mid }, include: { organization: true } } },
    });
    const membership = user?.memberships[0];
    if (!membership && !(await this.prisma.organization.findUnique({ where: { id: payload.org }, select: { id: true } }))) {
      throw new UnauthorizedException(WORKSPACE_DELETED);
    }
    if (!user || !membership || !user.refreshTokenHash) throw new UnauthorizedException('Session expired');

    const hashed = hashToken(refreshToken);
    if (hashed !== user.refreshTokenHash) throw new UnauthorizedException('Session expired');

    return this.buildAuthResponse(user, membership, membership.organization.name);
  }

  async logout(userId: string): Promise<void> {
    await this.prisma.user.update({ where: { id: userId }, data: { refreshTokenHash: null } });
    this.sessionEvents.revoke({ userId });
  }

  async createInvite(params: {
    organizationId: string;
    invitedById: string;
    email: string;
    role: Role;
  }): Promise<{ token: string; expiresAt: Date; email: string; role: Role }> {
    const email = params.email.toLowerCase().trim();
    const existingMember = await this.prisma.membership.findFirst({
      where: { organizationId: params.organizationId, user: { email } },
    });
    if (existingMember) throw new ConflictException('This person is already in your team.');

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.$transaction([
      cancelInvites(this.prisma, params.organizationId, { email }), // the new link replaces older ones
      this.prisma.invite.create({
        data: {
          organizationId: params.organizationId,
          invitedById: params.invitedById,
          email,
          role: params.role,
          tokenHash,
          expiresAt,
        },
      }),
    ]);
    this.logger.log(`Invite created to org ${params.organizationId}`);
    return { token, expiresAt, email, role: params.role };
  }

  async previewInvite(token: string): Promise<InvitePreviewDto> {
    const invite = await this.findOpenInvite(token);
    const account = await this.prisma.user.findUnique({
      where: { email: invite.email },
      select: { id: true },
    });
    return {
      email: invite.email,
      organizationName: invite.organization.name,
      invitedByName: invite.invitedBy.name,
      hasAccount: !!account,
    };
  }

  /** The invite this link belongs to, or an error that says why it cannot be used. */
  private async findOpenInvite(token: string) {
    const invite = await this.prisma.invite.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { organization: true, invitedBy: { select: { name: true } } },
    });
    if (!invite) throw new NotFoundException('This invite link is not valid. Ask for a new one.');
    if (invite.status === InviteStatus.ACCEPTED) {
      throw new BadRequestException('This invite was already used. Sign in instead.');
    }
    // The inviter may have lost the right to invite since. Such an invite counts as cancelled.
    const inviterMayInvite = await this.prisma.membership.findFirst({
      where: {
        organizationId: invite.organizationId,
        userId: invite.invitedById,
        role: { in: [Role.OWNER, Role.ADMIN] },
      },
      select: { id: true },
    });
    if (invite.status === InviteStatus.REVOKED || !inviterMayInvite) {
      throw new BadRequestException('This invite was cancelled or replaced. Ask for a new link.');
    }
    if (invite.expiresAt < new Date()) {
      await this.prisma.invite.updateMany({
        where: { id: invite.id, status: InviteStatus.PENDING },
        data: { status: InviteStatus.EXPIRED },
      });
      throw new BadRequestException('This invite has expired. Ask for a new link.');
    }
    return invite;
  }

  async acceptInvite(dto: AcceptInviteDto, ip: string): Promise<AuthResponseDto> {
    const invite = await this.findOpenInvite(dto.token);

    // The inviter also holds the token, so it does not prove who is accepting. An existing
    // account must prove itself with its own password and is never modified here.
    const existing = await this.prisma.user.findUnique({ where: { email: invite.email } });
    if (
      existing &&
      !(await this.passwordMatches(existing.email, existing.passwordHash, dto.password, ip))
    ) {
      throw new UnauthorizedException(
        `This email already has an ${APP_NAME} account. Enter its existing password to join.`,
      );
    }
    const passwordHash = existing?.passwordHash ?? (await argon2.hash(dto.password));

    const { user, membership } = await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await this.holdAccount(tx, existing);
        await this.assertNoOtherWorkspace(tx, existing.id, invite.organizationId);
      }
      // Consume the invite before joining: only one concurrent request can move it out of PENDING.
      const consumed = await tx.invite.updateMany({
        where: { id: invite.id, status: InviteStatus.PENDING },
        data: { status: InviteStatus.ACCEPTED, acceptedAt: new Date() },
      });
      if (consumed.count !== 1) {
        throw new BadRequestException('This invite was already used. Sign in instead.');
      }
      // Another open link for the same person could let them back in after being removed.
      await cancelInvites(tx, invite.organizationId, { email: invite.email });

      const user =
        existing ??
        (await this.createUser(tx, {
          email: invite.email,
          passwordHash,
          name: dto.name.trim(),
        }));
      // Someone who is already a member keeps their current role.
      const membership = await tx.membership.upsert({
        where: { organizationId_userId: { organizationId: invite.organizationId, userId: user.id } },
        create: { organizationId: invite.organizationId, userId: user.id, role: invite.role },
        update: {},
      });
      return { user, membership };
    });

    await this.limits.remember(placeOf(user.email, ip), KNOWN_PLACE_MS);
    return this.buildAuthResponse(user, membership, invite.organization.name);
  }

  /**
   * Signing in always opens the oldest workspace, so a second one could not be reached again. Refused
   * until people can switch. Members of this workspace may still use the link, and the invite stays open.
   */
  private async assertNoOtherWorkspace(
    tx: Prisma.TransactionClient,
    userId: string,
    organizationId: string,
  ): Promise<void> {
    const memberships = await tx.membership.findMany({
      where: { userId },
      select: { organizationId: true, organization: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (memberships.length === 0 || memberships.some((m) => m.organizationId === organizationId)) return;
    throw new ConflictException(
      `You already belong to ${memberships[0].organization.name}. For now, one email works with one workspace. Ask for an invite to another email address.`,
    );
  }

  /**
   * Keeps an account that is about to join a workspace from being deleted meanwhile. Writing the row
   * locks it, and finds nothing if the account was deleted or its password changed since we read it.
   */
  private async holdAccount(tx: Prisma.TransactionClient, { id, passwordHash }: User): Promise<void> {
    const { count } = await tx.user.updateMany({ where: { id, passwordHash }, data: { passwordHash } });
    if (count !== 1) throw new ConflictException('This account just changed. Try again.');
  }

  private async createUser(
    tx: Prisma.TransactionClient,
    data: Pick<User, 'email' | 'passwordHash' | 'name'>,
  ): Promise<User> {
    try {
      return await tx.user.create({ data });
    } catch (err) {
      // The email was registered after we looked it up. Roll back, so an invite stays usable.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('Email already registered');
      }
      throw err;
    }
  }

  private async buildAuthResponse(
    user: User,
    membership: Membership,
    organizationName: string,
  ): Promise<AuthResponseDto> {
    const payload: JwtAccessPayload = {
      sub: user.id,
      email: user.email,
      org: membership.organizationId,
      mid: membership.id,
    };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      expiresIn: this.config.get('JWT_ACCESS_TTL', { infer: true }),
    });
    const refreshToken = await this.jwt.signAsync(payload, {
      secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
      expiresIn: this.config.get('JWT_REFRESH_TTL', { infer: true }),
    });
    // Not if the password was changed since we read it: that must end this session too.
    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, passwordHash: user.passwordHash },
      data: { refreshTokenHash: hashToken(refreshToken) },
    });
    if (count !== 1) throw new UnauthorizedException('Session expired');

    return {
      tokens: { accessToken, refreshToken },
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId: membership.organizationId,
        organizationName,
        role: membership.role,
        canHandOver: membership.canHandOver,
      },
    };
  }

  private async uniqueSlug(name: string): Promise<string> {
    const base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'workspace';
    let slug = base;
    let i = 1;
    while (await this.prisma.organization.findUnique({ where: { slug } })) {
      slug = `${base}-${i++}`;
    }
    return slug;
  }
}

/** Cancel the open invites to this workspace that were sent to this email, or by this person. */
export function cancelInvites(
  db: Prisma.TransactionClient,
  organizationId: string,
  which: { email: string } | { invitedById: string },
): Prisma.PrismaPromise<Prisma.BatchPayload> {
  return db.invite.updateMany({
    where: { organizationId, ...which, status: InviteStatus.PENDING },
    data: { status: InviteStatus.REVOKED },
  });
}
