import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Env } from 'src/config/env.schema';
import type { AuthenticatedUser } from 'src/common/types/request.types';

export interface JwtAccessPayload {
  sub: string;
  email: string;
  org: string;
  mid: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_ACCESS_SECRET', { infer: true }),
    });
  }

  async validate(payload: JwtAccessPayload): Promise<AuthenticatedUser> {
    const membership = await this.prisma.membership.findUnique({
      where: { id: payload.mid },
      include: { user: true },
    });
    if (!membership || membership.userId !== payload.sub || membership.organizationId !== payload.org) {
      throw new UnauthorizedException('Invalid session');
    }
    return {
      userId: membership.userId,
      email: membership.user.email,
      organizationId: membership.organizationId,
      role: membership.role,
      membershipId: membership.id,
    };
  }
}
