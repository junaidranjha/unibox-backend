import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import { publicAuthLimits } from './auth-limits';

/** For routes that anyone on the internet can call. */
@Injectable()
export class AuthLimitGuard implements CanActivate {
  constructor(private readonly limits: RateLimitService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { ip } = context.switchToHttp().getRequest<Request>();
    await this.limits.hit(publicAuthLimits(ip ?? ''));
    return true;
  }
}
