import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WebhookEventData, WebhookJobData } from 'src/queues/queue.constants';
import { WebhookInboxService } from 'src/webhooks/webhook-inbox.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { databaseSuite, testDatabaseUrl } from './test-database';

/** Also needs a real Redis: skipped unless TEST_REDIS_PORT is set too. */
const port = Number(process.env.TEST_REDIS_PORT);
const suite = port ? databaseSuite : describe.skip;

const event = { kind: 'meta', source: 'META', payload: { object: 'x' }, receivedAt: '' } as WebhookEventData;

suite('webhook inbox', () => {
  const connection = { host: '127.0.0.1', port };
  const name = `inbox-test-${Date.now()}`;
  let prisma: PrismaClient;
  let queue: Queue<WebhookJobData>;
  let inbox: WebhookInboxService;
  let handle: jest.SpyInstance;
  let worker: Worker<WebhookJobData>;

  const until = async (check: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error('did not happen in 5 seconds');
  };
  const events = () => prisma.webhookEvent.findMany();
  const makeDue = () => prisma.webhookEvent.updateMany({ data: { nextTryAt: new Date(0) } });

  // Not outside: a skipped suite still runs that code, without a database.
  beforeAll(() => {
    prisma = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    queue = new Queue(name, {
      connection,
      defaultJobOptions: { attempts: 2, backoff: { type: 'fixed', delay: 10 } },
    });
    inbox = new WebhookInboxService(prisma as never, queue as never);
    // Only the inbox is real: `handle`, which uses the other services, is replaced below.
    const processor: WebhookProcessor = Reflect.construct(WebhookProcessor, [
      prisma,
      ...Array(WebhookProcessor.length - 2).fill({}),
      inbox,
    ]);
    handle = jest.spyOn(processor as never, 'handle') as jest.SpyInstance;
    worker = new Worker(name, (job) => processor.process(job), { connection, autorun: false });
    void worker.run();
  });
  beforeEach(async () => {
    handle.mockReset().mockResolvedValue(undefined);
    await prisma.webhookEvent.deleteMany();
  });
  afterAll(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await prisma.webhookEvent.deleteMany();
    await prisma.$disconnect();
  });

  it('handles an event once and forgets it', async () => {
    await inbox.accept(event);
    await until(async () => (await events()).length === 0);
    expect(handle.mock.calls).toEqual([[event, false]]);
  });

  it('keeps an event the queue gave up on, and handles it later', async () => {
    handle.mockRejectedValue(new Error('database is down'));
    await inbox.accept(event);
    await until(async () => (await events())[0]?.failures === 1);
    expect((await events())[0].nextTryAt.getTime()).toBeGreaterThan(Date.now());

    handle.mockResolvedValue(undefined);
    await makeDue();
    await inbox.sweep();
    await until(async () => (await events()).length === 0);
    expect(handle).toHaveBeenLastCalledWith(event, true);
  });

  it('recovers events that Redis lost', async () => {
    await worker.pause();
    await inbox.accept(event);
    await until(async () => (await queue.getWaitingCount()) === 1);
    await queue.drain();
    worker.resume();
    await makeDue();
    await inbox.sweep();
    await until(async () => (await events()).length === 0);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('does not queue an event twice while it waits', async () => {
    await worker.pause();
    await inbox.accept(event);
    await makeDue();
    await inbox.sweep();
    await inbox.sweep();
    await sleep(200);
    expect(await queue.getWaitingCount()).toBe(1);
    worker.resume();
    await until(async () => (await events()).length === 0);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('accepts events while Redis is down', async () => {
    const noRedis = new Redis({ host: '127.0.0.1', port: 1, maxRetriesPerRequest: null });
    noRedis.on('error', () => undefined);
    const down = new Queue<WebhookJobData>(name, { connection: noRedis });
    down.on('error', () => undefined);
    const started = Date.now();
    await new WebhookInboxService(prisma as never, down as never).accept(event);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await events()).toHaveLength(1);
    noRedis.disconnect();
  });
});
