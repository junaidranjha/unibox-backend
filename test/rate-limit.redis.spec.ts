import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { RateLimitService, type Limit } from 'src/common/rate-limit/rate-limit.service';

/** On a real Redis. Skipped unless TEST_REDIS_PORT is set (on localhost). */
const port = Number(process.env.TEST_REDIS_PORT);
const suite = port ? describe : describe.skip;
const connect = (toPort: number): RateLimitService => {
  const values: Record<string, unknown> = { REDIS_HOST: '127.0.0.1', REDIS_PORT: toPort, REDIS_PASSWORD: '' };
  return new RateLimitService({ get: (key: string) => values[key] } as never);
};
const limit = (over: Partial<Limit> = {}): Limit => ({
  name: 'test',
  key: randomUUID(),
  max: 3,
  windowMs: 60_000,
  ...over,
});
const refused = { status: 429, response: { message: 'Too many tries. Wait a minute, then try again.' } };

suite('RateLimitService on a real Redis', () => {
  let service: RateLimitService;
  beforeAll(async () => {
    service = connect(port);
    while (service['redis'].status !== 'ready') await sleep(20); // until then it allows everything
  });
  afterAll(() => service.onModuleDestroy());

  it('allows up to the limit, also when tries arrive at once, and counts each key apart', async () => {
    const one = limit();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => service.hit([one])));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    await expect(service.hit([one])).rejects.toMatchObject(refused);
    await expect(service.hit([limit()])).resolves.toBeUndefined();
  });

  it('says how many minutes are left', async () => {
    const one = limit({ max: 0, windowMs: 15 * 60_000 });
    await expect(service.hit([one])).rejects.toMatchObject({
      response: { message: 'Too many tries. Wait 15 minutes, then try again.' },
    });
  });

  it('opens again after the window, which refused tries do not extend', async () => {
    const one = limit({ max: 1, windowMs: 600 });
    await service.hit([one]);
    await sleep(350);
    await expect(service.hit([one])).rejects.toMatchObject(refused);
    await sleep(350);
    await expect(service.hit([one])).resolves.toBeUndefined();
  });

  it('can look without counting', async () => {
    const one = limit({ max: 1 });
    for (let i = 0; i < 3; i++) await expect(service.check([one])).resolves.toBeUndefined();
    await service.hit([one]);
    await expect(service.check([one])).rejects.toMatchObject(refused);
  });

  it('gives back tries, never below zero', async () => {
    const one = limit({ max: 1 });
    for (let i = 0; i < 5; i++) {
      await service.hit([one]);
      await service.refund([one]);
    }
    await service.refund([one]);
    await service.hit([one]);
    await expect(service.hit([one])).rejects.toMatchObject(refused);
  });

  it('does not use up later limits once an earlier one refuses', async () => {
    const strict = limit({ max: 1 });
    const wide = limit({ max: 2 });
    await service.hit([strict, wide]);
    for (let i = 0; i < 5; i++) await expect(service.hit([strict, wide])).rejects.toMatchObject(refused);
    await expect(service.hit([wide])).resolves.toBeUndefined();
  });

  it('remembers a place until the time is over', async () => {
    const place = randomUUID();
    expect(await service.isRemembered(place)).toBe(false);
    await service.remember(place, 300);
    expect(await service.isRemembered(place)).toBe(true);
    expect(await service.isRemembered(randomUUID())).toBe(false);
    await sleep(400);
    expect(await service.isRemembered(place)).toBe(false);
  });

  it('lets people in while Redis is down', async () => {
    const down = connect(1);
    const one = limit({ max: 0 });
    await expect(down.hit([one])).resolves.toBeUndefined();
    await expect(down.refund([one])).resolves.toBeUndefined();
    await expect(down.remember('x', 1)).resolves.toBeUndefined();
    await expect(down.isRemembered('x')).resolves.toBe(false);
    down.onModuleDestroy();
  });
});
