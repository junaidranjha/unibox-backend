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
  /** Set by the JWT library, in seconds. */
  iat?: number;
}

/** Whether this token is from before the password was last changed, which ended all sessions. */
export const isFromOldPassword = (
  { iat }: Pick<JwtAccessPayload, 'iat'>,
  { passwordChangedAt }: { passwordChangedAt: Date | null },
): boolean => !!passwordChangedAt && (iat ?? 0) * 1000 < passwordChangedAt.getTime();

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
      // Runs for every request, so without the lists a membership may hold.
      select: { id: true, userId: true, organizationId: true, role: true, user: true },
    });
    if (!membership || membership.userId !== payload.sub || membership.organizationId !== payload.org) {
      throw new UnauthorizedException('Invalid session');
    }
    if (isFromOldPassword(payload, membership.user)) {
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
