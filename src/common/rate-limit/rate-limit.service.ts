import { HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { createHash } from 'node:crypto';
import type { Env } from 'src/config/env.schema';

export interface Limit {
  name: string;
  /** Who is counted, such as an address or an email. Only its hash reaches Redis. */
  key: string;
  max: number;
  windowMs: number;
  /** What to say when it is used up, if "Too many tries" is not helpful. `wait` is like "5 minutes". */
  message?: (wait: string) => string;
  /** For what must not happen without a limit. Without Redis it is refused then. */
  isStrict?: boolean;
}

/** Counts one try. The first one starts the window, so later tries cannot extend it. */
const HIT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}`;

const REFUND = `
if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then redis.call('DECR', KEYS[1]) end`;

const redisKey = ({ name, key }: Pick<Limit, 'name' | 'key'>): string =>
  `unibox:limit:${name}:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;

/**
 * Limits how often something may be tried, counted in Redis so all backend instances share it. If
 * Redis does not answer, the try is allowed: a broken Redis must not lock everybody out. See `isStrict`.
 */
@Injectable()
export class RateLimitService implements OnModuleDestroy {
  private readonly logger = new Logger(RateLimitService.name);
  private readonly redis: Redis;

  constructor(config: ConfigService<Env, true>) {
    this.redis = new Redis({
      host: config.get('REDIS_HOST', { infer: true }),
      port: config.get('REDIS_PORT', { infer: true }),
      password: config.get('REDIS_PASSWORD', { infer: true }) || undefined,
      maxRetriesPerRequest: 1,
      commandTimeout: 3000,
      enableOfflineQueue: false,
    });
    this.redis.on('error', (err) => this.logger.warn(`Redis: ${err.message}`));
  }

  onModuleDestroy(): void {
    this.redis.disconnect();
  }

  /** Count one try against each limit in order, and refuse with 429 at the first one used up. */
  async hit(limits: Limit[]): Promise<void> {
    for (const limit of limits) {
      let count: number;
      let msLeft: number;
      try {
        [count, msLeft] = (await this.redis.eval(HIT, 1, redisKey(limit), limit.windowMs)) as [number, number];
      } catch (err) {
        this.logger.error(`Limit "${limit.name}" not checked: ${(err as Error).message}`);
        if (limit.isStrict) throw new ServiceUnavailableException('That does not work right now. Try again in a minute.');
        continue;
      }
      if (count > limit.max) {
        if (count === limit.max + 1) this.logger.warn(`Limit "${limit.name}" reached`);
        throw tooManyTries(msLeft, limit.message);
      }
    }
  }

  /** Refuse with 429 if a limit is used up, without counting this try. */
  async check(limits: Limit[]): Promise<void> {
    for (const limit of limits) {
      let count: number;
      let msLeft: number;
      try {
        const key = redisKey(limit);
        [count, msLeft] = await Promise.all([this.redis.get(key).then(Number), this.redis.pttl(key)]);
      } catch (err) {
        this.logger.error(`Limit "${limit.name}" not checked: ${(err as Error).message}`);
        continue;
      }
      if (count >= limit.max) throw tooManyTries(msLeft, limit.message);
    }
  }

  /** Give back a try that turned out to be fine, so only failures add up. */
  async refund(limits: Limit[]): Promise<void> {
    try {
      await Promise.all(limits.map((limit) => this.redis.eval(REFUND, 1, redisKey(limit))));
    } catch (err) {
      this.logger.error(`Limits not refunded: ${(err as Error).message}`);
    }
  }

  /** Start counting from zero again. */
  async clear(limits: Limit[]): Promise<void> {
    try {
      await this.redis.del(...limits.map(redisKey));
    } catch (err) {
      this.logger.error(`Limits not cleared: ${(err as Error).message}`);
    }
  }

  /** Remember a place, so that a limit meant for strangers can leave it out. */
  async remember(place: string, ms: number): Promise<void> {
    try {
      await this.redis.set(redisKey({ name: 'known', key: place }), 1, 'PX', ms);
    } catch (err) {
      this.logger.error(`Place not remembered: ${(err as Error).message}`);
    }
  }

  async isRemembered(place: string): Promise<boolean> {
    try {
      return (await this.redis.exists(redisKey({ name: 'known', key: place }))) === 1;
    } catch {
      return false;
    }
  }
}

function tooManyTries(
  msLeft: number,
  message = (wait: string): string => `Too many tries. Wait ${wait}, then try again.`,
): HttpException {
  const minutes = Math.max(1, Math.ceil(msLeft / 60_000));
  return new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      error: 'Too Many Requests',
      message: message(minutes === 1 ? 'a minute' : `${minutes} minutes`),
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
