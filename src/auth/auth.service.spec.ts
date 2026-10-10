import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { Role } from '@prisma/client';
import { AuthService } from './auth.service';
import { PrismaService } from 'src/prisma/prisma.service';

const mkPrisma = (): jest.Mocked<Pick<PrismaService,
  '$transaction' | 'user' | 'organization' | 'membership' | 'invite'>> =>
  ({
    $transaction: jest.fn(async (cb: any) => (typeof cb === 'function' ? cb(prismaInner) : Promise.all(cb))),
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    organization: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    membership: {
      create: jest.fn(),
      upsert: jest.fn(),
    },
    invite: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  }) as any;

let prisma: ReturnType<typeof mkPrisma>;
let prismaInner: ReturnType<typeof mkPrisma>;

describe('AuthService', () => {
  let service: AuthService;
  let jwt: JwtService;

  beforeEach(async () => {
    prisma = mkPrisma();
    prismaInner = prisma;
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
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
              }[k]),
            ),
          },
        },
      ],
    }).compile();

    service = module.get(AuthService);
    jwt = module.get(JwtService);
  });

  describe('signup', () => {
    it('creates org + user + owner membership and returns tokens', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(null);
      prisma.organization.findUnique.mockResolvedValue(null);
      prisma.organization.create.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' } as any);
      prisma.user.create.mockResolvedValue({ id: 'u1', email: 'a@b.c', name: 'A' } as any);
      prisma.membership.create.mockResolvedValue({ id: 'm1', organizationId: 'o1', userId: 'u1', role: Role.OWNER } as any);
      prisma.user.update.mockResolvedValue({} as any);

      const result = await service.signup({
        email: 'A@B.c',
        password: 'password1',
        name: 'A',
        organizationName: 'Acme',
      });

      expect(result.user.role).toBe(Role.OWNER);
      expect(result.tokens.accessToken).toBe('tok');
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ email: 'a@b.c' }) }),
      );
      expect(jwt.signAsync).toHaveBeenCalledTimes(2);
    });

    it('rejects duplicate email', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'u1' } as any);
      await expect(
        service.signup({ email: 'a@b.c', password: 'password1', name: 'A' }),
      ).rejects.toBeInstanceOf(ConflictException);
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
      await expect(service.login({ email: 'a@b.c', password: 'wrong' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });
});
