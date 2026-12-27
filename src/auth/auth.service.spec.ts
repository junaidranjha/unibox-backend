import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { InviteStatus, Prisma, Role } from '@prisma/client';
import { AuthService } from './auth.service';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';

// Its exports are read-only; a copy can be spied on.
jest.mock('argon2', () => ({ __esModule: true, ...jest.requireActual('argon2') }));

const IP = '203.0.113.7';

const mkPrisma = () => {
  const models = {
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn(),
    },
    organization: { findUnique: jest.fn(), create: jest.fn() },
    membership: { create: jest.fn(), upsert: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    invite: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  return {
    ...models,
    $transaction: jest.fn(async (cb: (tx: typeof models) => Promise<unknown>) => cb(models)),
  };
};

let prisma: ReturnType<typeof mkPrisma>;

describe('AuthService', () => {
  let service: AuthService;
  let jwt: JwtService;
  let sessionEvents: { revoke: jest.Mock };
  let limits: { hit: jest.Mock; refund: jest.Mock; remember: jest.Mock; isRemembered: jest.Mock };

  /** As it is until launch, so everything but signing up is tested that way. */
  let isSignupOpen: boolean;

  beforeEach(async () => {
    isSignupOpen = false;
    prisma = mkPrisma();
    sessionEvents = { revoke: jest.fn() };
    limits = {
      hit: jest.fn(),
      refund: jest.fn(),
      remember: jest.fn(),
      isRemembered: jest.fn().mockResolvedValue(false),
    };
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: SessionEventsService, useValue: sessionEvents },
        { provide: RateLimitService, useValue: limits },
        {
          provide: JwtService,
          useValue: { signAsync: jest.fn(async () => 'tok'), verifyAsync: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((k: string) =>
              ({
                JWT_ACCESS_SECRET: 'a-secret-with-enough-length',
                JWT_REFRESH_SECRET: 'r-secret-with-enough-length',
                JWT_ACCESS_TTL: '15m',
                JWT_REFRESH_TTL: '7d',
                FRONTEND_URL: 'http://localhost:3000',
                PUBLIC_SIGNUP_ENABLED: isSignupOpen,
              }[k]),
            ),
          },
        },
      ],
    }).compile();

    service = module.get(AuthService);
    jwt = module.get(JwtService);
  });

  describe('while sign-up is closed', () => {
    const dto = { email: 'a@b.c', password: 'password1', name: 'A' };

    it('answers the same for every email, without looking it up, and still counts the try', async () => {
      await expect(service.signup(dto, IP)).rejects.toThrow(
        new ForbiddenException('ingeniousTrio is not open yet. If you were invited, use the link you were sent.'),
      );
      expect(limits.hit.mock.lastCall![0].map((l: { name: string }) => l.name)).toEqual(['signup']);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('does not send somebody without a workspace to a page that is closed', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1', passwordHash: await argon2.hash('password1'), memberships: [] });
      await expect(service.login(dto, IP)).rejects.toThrow(/^You no longer belong to a workspace\. Ask for a new invite\.$/);
      isSignupOpen = true;
      await expect(service.login(dto, IP)).rejects.toThrow(/or create a workspace/);
    });
  });

  describe('signup', () => {
    beforeEach(() => {
      isSignupOpen = true;
    });

    it('creates org + user + owner membership and returns tokens', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(null);
      prisma.organization.findUnique.mockResolvedValue(null);
      prisma.organization.create.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' } as any);
      prisma.user.create.mockResolvedValue({ id: 'u1', email: 'a@b.c', name: 'A' } as any);
      prisma.membership.create.mockResolvedValue({ id: 'm1', organizationId: 'o1', userId: 'u1', role: Role.OWNER } as any);

      const result = await service.signup({
        email: 'A@B.c',
        password: 'password1',
        name: 'A',
        organizationName: 'Acme',
      }, IP);

      expect(result.user.role).toBe(Role.OWNER);
      expect(result.tokens.accessToken).toBe('tok');
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ email: 'a@b.c' }) }),
      );
      expect(jwt.signAsync).toHaveBeenCalledTimes(2);
    });

    it('rejects duplicate email', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', memberships: [{ id: 'm1' }] } as any);
      await expect(
        service.signup({ email: 'a@b.c', password: 'password1', name: 'A' }, IP),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('lets someone without a workspace start one, but only with their own password', async () => {
      const removed = {
        id: 'u1',
        email: 'a@b.c',
        name: 'A',
        passwordHash: await argon2.hash('password1'),
        memberships: [],
      };
      prisma.user.findUnique.mockResolvedValue(removed as any);
      prisma.organization.findUnique.mockResolvedValue(null);
      prisma.organization.create.mockResolvedValue({ id: 'o9', name: 'New' } as any);
      prisma.membership.create.mockResolvedValue({ id: 'm9', organizationId: 'o9', role: Role.OWNER } as any);
      const dto = { email: 'a@b.c', name: 'A', organizationName: 'New' };

      await expect(service.signup({ ...dto, password: 'not-theirs' }, IP)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(prisma.organization.create).not.toHaveBeenCalled();

      const result = await service.signup({ ...dto, password: 'password1' }, IP);
      expect(result.user).toMatchObject({ id: 'u1', organizationId: 'o9' });
      expect(prisma.user.create).not.toHaveBeenCalled();
    });
  });

  describe('login', () => {
    it('rejects wrong password', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        passwordHash: await argon2.hash('right'),
        memberships: [{ id: 'm1', organizationId: 'o1', role: Role.OWNER, organization: { name: 'Acme' } }],
      } as any);
      await expect(service.login({ email: 'a@b.c', password: 'wrong' }, IP)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  it('tells a removed person why they cannot sign in, but only with the right password', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      passwordHash: await argon2.hash('right'),
      memberships: [],
    } as any);
    await expect(service.login({ email: 'a@b.c', password: 'right' }, IP)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.login({ email: 'a@b.c', password: 'wrong' }, IP)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  describe('password limits', () => {
    const account = async () => ({
      id: 'u1',
      email: 'a@b.c',
      name: 'A',
      passwordHash: await argon2.hash('right-password'),
      memberships: [{ id: 'm1', organizationId: 'o1', role: Role.AGENT, organization: { name: 'Acme' } }],
    });

    it('gives the try back only after the right password', async () => {
      prisma.user.findUnique.mockResolvedValue(await account());
      await expect(service.login({ email: 'a@b.c', password: 'wrong' }, IP)).rejects.toThrow();
      expect(limits.refund).not.toHaveBeenCalled();
      await service.login({ email: 'a@b.c', password: 'right-password' }, IP);
      expect(limits.refund.mock.calls).toEqual([limits.hit.mock.lastCall]);
    });

    it('leaves the account-wide limit out only where the person signed in before', async () => {
      prisma.user.findUnique.mockResolvedValue(await account());
      const limitsUsed = () => limits.hit.mock.lastCall![0].map((l: { name: string }) => l.name);
      await expect(service.login({ email: 'a@b.c', password: 'wrong' }, IP)).rejects.toThrow();
      expect(limitsUsed()).toEqual(['password', 'password-network', 'password-account']);
      expect(limits.remember).not.toHaveBeenCalled();

      await service.login({ email: 'A@b.c', password: 'right-password' }, IP);
      const place = limits.remember.mock.lastCall![0];
      limits.isRemembered.mockImplementation(async (asked: string) => asked === place);
      await service.login({ email: 'a@b.c', password: 'right-password' }, IP);
      expect(limitsUsed()).toEqual(['password', 'password-network']);
      await service.login({ email: 'a@b.c', password: 'right-password' }, '203.0.113.8');
      expect(limitsUsed()).toContain('password-account');
    });

    it('refuses even the right password once the limit is reached', async () => {
      prisma.user.findUnique.mockResolvedValue(await account());
      limits.hit.mockRejectedValue(new Error('429'));
      await expect(service.login({ email: 'a@b.c', password: 'right-password' }, IP)).rejects.toThrow('429');
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('gives no session when the password was changed while signing in', async () => {
      prisma.user.findUnique.mockResolvedValue(await account());
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.login({ email: 'a@b.c', password: 'right-password' }, IP)).rejects.toThrow('Session expired');
    });

    it('treats an unknown email the same way as a wrong password', async () => {
      const verify = jest.spyOn(argon2, 'verify');
      prisma.user.findUnique.mockResolvedValue(null);
      const attempt = service.login({ email: 'nobody@b.c', password: 'x' }, IP);
      await expect(attempt).rejects.toThrow(new UnauthorizedException('Invalid credentials'));
      expect(limits.hit).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
      verify.mockRestore();
    });
  });

  describe('logout', () => {
    it('clears the refresh token and ends all live sessions', async () => {
      await service.logout('u1');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { refreshTokenHash: null },
      });
      expect(sessionEvents.revoke).toHaveBeenCalledWith({ userId: 'u1' });
    });
  });

  describe('refresh', () => {
    it('says that the workspace was deleted, and only then', async () => {
      (jwt.verifyAsync as jest.Mock).mockResolvedValue({ sub: 'u1', mid: 'm1', org: 'o1' });
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.organization.findUnique.mockResolvedValue(null);
      await expect(service.refresh('r')).rejects.toThrow('This workspace was deleted by its owner.');
      prisma.organization.findUnique.mockResolvedValue({ id: 'o1' });
      await expect(service.refresh('r')).rejects.toThrow('Session expired');
    });
  });

  describe('acceptInvite', () => {
    const dto = { token: 'invite-token', name: 'Typed Name', password: 'typed-password' };
    const invite = {
      id: 'i1',
      organizationId: 'o2',
      email: 'a@b.c',
      invitedById: 'u-olivia',
      role: Role.AGENT,
      status: InviteStatus.PENDING as InviteStatus,
      expiresAt: new Date(Date.now() + 60_000),
      organization: { name: 'Second Org' },
      invitedBy: { name: 'Olivia' },
    };
    const existingUser = async (password: string) => ({
      id: 'u1',
      email: 'a@b.c',
      name: 'Original Name',
      passwordHash: await argon2.hash(password),
    });

    beforeEach(() => {
      prisma.invite.findUnique.mockResolvedValue(invite);
      prisma.invite.updateMany.mockResolvedValue({ count: 1 });
      prisma.membership.findFirst.mockResolvedValue({ id: 'm-olivia' });
      prisma.membership.upsert.mockImplementation(async ({ create }) => ({ id: 'm2', ...create }));
    });

    it('refuses an existing user with the wrong password and changes nothing', async () => {
      prisma.user.findUnique.mockResolvedValue(await existingUser('real-password'));

      const attempt = service.acceptInvite(dto, IP);
      await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(attempt).rejects.toThrow(
        /^This email already has an ingeniousTrio account\. Enter its existing password to join\.$/,
      );

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(prisma.user.upsert).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.membership.create).not.toHaveBeenCalled();
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
      expect(prisma.invite.updateMany).not.toHaveBeenCalled();
    });

    it('adds a membership for an existing user with the right password, keeping hash and name', async () => {
      prisma.user.findUnique.mockResolvedValue(await existingUser(dto.password));

      const result = await service.acceptInvite(dto, IP);

      expect(result.user).toMatchObject({
        id: 'u1',
        name: 'Original Name',
        organizationId: 'o2',
        role: Role.AGENT,
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.user.upsert).not.toHaveBeenCalled();
      // The first write only locks the account. The other is the new session's refresh token.
      expect(prisma.user.update).not.toHaveBeenCalled();
      const { passwordHash } = await prisma.user.findUnique.mock.results[0].value;
      expect(prisma.user.updateMany.mock.calls).toEqual([
        [{ where: { id: 'u1', passwordHash }, data: { passwordHash } }],
        [{ where: { id: 'u1', passwordHash: expect.any(String) }, data: { refreshTokenHash: expect.any(String) } }],
      ]);
    });

    it('does not change the role of someone who is already a member', async () => {
      prisma.user.findUnique.mockResolvedValue(await existingUser(dto.password));
      prisma.membership.upsert.mockImplementation(async ({ update }) => ({
        id: 'm2',
        organizationId: 'o2',
        userId: 'u1',
        role: Role.OWNER,
        ...update,
      }));

      const result = await service.acceptInvite(dto, IP);
      expect(result.user.role).toBe(Role.OWNER);
    });

    it('creates an account for a new email', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockImplementation(async ({ data }) => ({ id: 'u-new', ...data }));

      const result = await service.acceptInvite(dto, IP);

      const { data } = prisma.user.create.mock.calls[0][0];
      expect(data).toMatchObject({ email: 'a@b.c', name: 'Typed Name' });
      expect(await argon2.verify(data.passwordHash, dto.password)).toBe(true);
      expect(result.user).toMatchObject({ id: 'u-new', organizationId: 'o2', role: Role.AGENT });
      expect(prisma.invite.updateMany).toHaveBeenCalledWith({
        where: { id: 'i1', status: InviteStatus.PENDING },
        data: { status: InviteStatus.ACCEPTED, acceptedAt: expect.any(Date) },
      });
    });

    it('cancels other open invites of the same person', async () => {
      prisma.user.findUnique.mockResolvedValue(await existingUser(dto.password));
      await service.acceptInvite(dto, IP);
      expect(prisma.invite.updateMany).toHaveBeenLastCalledWith({
        where: { organizationId: 'o2', email: 'a@b.c', status: InviteStatus.PENDING },
        data: { status: InviteStatus.REVOKED },
      });
    });

    it('shows what an open invite is for, and refuses a cancelled one', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' } as any);
      expect(await service.previewInvite('invite-token')).toEqual({
        email: 'a@b.c',
        organizationName: 'Second Org',
        invitedByName: 'Olivia',
        hasAccount: true,
      });
      prisma.invite.findUnique.mockResolvedValue({ ...invite, status: InviteStatus.REVOKED });
      await expect(service.previewInvite('invite-token')).rejects.toThrow(/cancelled/);
      await expect(service.acceptInvite(dto, IP)).rejects.toThrow(/cancelled/);
    });

    it('refuses an invite whose sender is no longer an owner or admin there', async () => {
      prisma.membership.findFirst.mockResolvedValue(null);
      await expect(service.previewInvite('invite-token')).rejects.toThrow(/cancelled/);
      await expect(service.acceptInvite(dto, IP)).rejects.toThrow(/cancelled/);
      expect(prisma.membership.findFirst.mock.lastCall[0].where).toEqual({
        organizationId: 'o2',
        userId: 'u-olivia',
        role: { in: [Role.OWNER, Role.ADMIN] },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('counts a wrong password like one at sign-in', async () => {
      prisma.user.findUnique.mockResolvedValue(await existingUser('real-password'));
      await expect(service.acceptInvite(dto, IP)).rejects.toThrow();
      const atAccept = limits.hit.mock.lastCall;
      await expect(service.login({ email: 'A@b.c', password: 'x' }, IP)).rejects.toThrow();
      expect(limits.hit.mock.lastCall).toEqual(atAccept);
      expect(limits.refund).not.toHaveBeenCalled();
    });

    it('refuses an invite that was already used', async () => {
      prisma.invite.findUnique.mockResolvedValue({ ...invite, status: InviteStatus.ACCEPTED });
      await expect(service.acceptInvite(dto, IP)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses the loser when two requests accept the same invite at once', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.invite.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.acceptInvite(dto, IP)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('reports a conflict if the email is registered while accepting', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'x' }),
      );
      await expect(service.acceptInvite(dto, IP)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });
  });
});
