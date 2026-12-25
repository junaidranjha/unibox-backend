import {
  BadRequestException,
  ConflictException,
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
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { Env } from 'src/config/env.schema';
import type { JwtAccessPayload } from './strategies/jwt.strategy';
import type { AcceptInviteDto, AuthResponseDto, LoginDto, SignupDto } from './dto/auth.dto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessionEvents: SessionEventsService,
  ) {}

  async signup(dto: SignupDto): Promise<AuthResponseDto> {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    if (existing) throw new ConflictException('Email already registered');

    const passwordHash = await argon2.hash(dto.password);
    const orgName = (dto.organizationName ?? `${dto.name}'s Workspace`).trim();
    const slug = await this.uniqueSlug(orgName);

    const { user, membership, organization } = await this.prisma.$transaction(async (tx) => {
      const organization = await tx.organization.create({
        data: { name: orgName, slug },
      });
      const user = await tx.user.create({
        data: {
          email: dto.email.toLowerCase(),
          passwordHash,
          name: dto.name.trim(),
        },
      });
      const membership = await tx.membership.create({
        data: { organizationId: organization.id, userId: user.id, role: Role.OWNER },
      });
      return { user, membership, organization };
    });

    return this.buildAuthResponse(user, membership, organization.name);
  }

  async login(dto: LoginDto): Promise<AuthResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
      include: { memberships: { include: { organization: true }, orderBy: { createdAt: 'asc' } } },
    });
    if (!user) throw new UnauthorizedException('Invalid credentials');
    const ok = await argon2.verify(user.passwordHash, dto.password);
    if (!ok) throw new UnauthorizedException('Invalid credentials');

    const membership = user.memberships[0];
    if (!membership) throw new UnauthorizedException('No organization membership');
    return this.buildAuthResponse(user, membership, membership.organization.name);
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
    if (!user || !membership || !user.refreshTokenHash) throw new UnauthorizedException('Session expired');

    const hashed = this.hashToken(refreshToken);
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
    if (existingMember) throw new ConflictException('User already a member');

    const token = randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(token);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.invite.create({
      data: {
        organizationId: params.organizationId,
        invitedById: params.invitedById,
        email,
        role: params.role,
        tokenHash,
        expiresAt,
      },
    });
    this.logger.log(`Invite created for ${email} to org ${params.organizationId}`);
    return { token, expiresAt, email, role: params.role };
  }

  async acceptInvite(dto: AcceptInviteDto): Promise<AuthResponseDto> {
    const tokenHash = this.hashToken(dto.token);
    const invite = await this.prisma.invite.findUnique({
      where: { tokenHash },
      include: { organization: true },
    });
    if (!invite) throw new NotFoundException('Invite not found');
    if (invite.status !== InviteStatus.PENDING) throw new BadRequestException('Invite already used');
    if (invite.expiresAt < new Date()) {
      await this.prisma.invite.updateMany({
        where: { id: invite.id, status: InviteStatus.PENDING },
        data: { status: InviteStatus.EXPIRED },
      });
      throw new BadRequestException('Invite expired');
    }

    // The inviter also holds the token, so it does not prove who is accepting. An existing
    // account must prove itself with its own password and is never modified here.
    const existing = await this.prisma.user.findUnique({ where: { email: invite.email } });
    if (existing && !(await argon2.verify(existing.passwordHash, dto.password))) {
      throw new UnauthorizedException(
        'This email already has a Unibox account. Enter its existing password to join.',
      );
    }
    const passwordHash = existing?.passwordHash ?? (await argon2.hash(dto.password));

    const { user, membership } = await this.prisma.$transaction(async (tx) => {
      // Consume the invite first: only one concurrent request can move it out of PENDING.
      const consumed = await tx.invite.updateMany({
        where: { id: invite.id, status: InviteStatus.PENDING },
        data: { status: InviteStatus.ACCEPTED, acceptedAt: new Date() },
      });
      if (consumed.count !== 1) throw new BadRequestException('Invite already used');

      const user =
        existing ??
        (await this.createInvitedUser(tx, {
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

    return this.buildAuthResponse(user, membership, invite.organization.name);
  }

  private async createInvitedUser(
    tx: Prisma.TransactionClient,
    data: Pick<User, 'email' | 'passwordHash' | 'name'>,
  ): Promise<User> {
    try {
      return await tx.user.create({ data });
    } catch (err) {
      // The email was registered after we looked it up. Roll back so the invite stays usable.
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
    await this.prisma.user.update({
      where: { id: user.id },
      data: { refreshTokenHash: this.hashToken(refreshToken) },
    });

    return {
      tokens: { accessToken, refreshToken },
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId: membership.organizationId,
        organizationName,
        role: membership.role,
      },
    };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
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
