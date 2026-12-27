import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WebhookEventData, WebhookJobData } from 'src/queues/queue.constants';
import { AccountProcessor } from 'src/webhooks/account.processor';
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
  let historyQueue: Queue<WebhookJobData>;
  let accountQueue: Queue<WebhookJobData>;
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
  const off = { get: () => false } as never;
  beforeAll(() => {
    prisma = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    queue = new Queue(name, {
      connection,
      defaultJobOptions: { attempts: 2, backoff: { type: 'fixed', delay: 10 } },
    });
    historyQueue = new Queue(`${name}-history`, { connection });
    accountQueue = new Queue(`${name}-account`, { connection });
    inbox = new WebhookInboxService(prisma as never, queue as never, historyQueue as never, accountQueue as never, off);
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
    await prisma.phoneAppEvent.deleteMany();
  });
  afterAll(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    for (const other of [historyQueue, accountQueue]) {
      await other.obliterate({ force: true });
      await other.close();
    }
    await prisma.webhookEvent.deleteMany();
    await prisma.phoneAppEvent.deleteMany();
    await prisma.$disconnect();
  });

  it('handles an event once and forgets it', async () => {
    await inbox.accept(event);
    await until(async () => (await events()).length === 0);
    expect(handle.mock.calls).toEqual([[event, { isRetry: false, isLast: false }]]);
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
    expect(handle).toHaveBeenLastCalledWith(event, { isRetry: true, isLast: true });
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

  describe('events that must not hold up live messages', () => {
    const change = (field: string, value: object = {}) => ({ field, value });
    const mixed = {
      object: 'whatsapp_business_account',
      entry: [{
        id: '7', time: 5,
        changes: [change('history'), change('messages'), change('smb_app_state_sync'), change('account_update')],
      }],
    };
    const accept = (payload: unknown) => inbox.accept({ ...event, payload } as WebhookEventData);
    const others = () => prisma.phoneAppEvent.findMany({ orderBy: { kind: 'asc' } });
    const waiting = async () => [
      await queue.getWaitingCount(), await historyQueue.getWaitingCount(), await accountQueue.getWaitingCount(),
    ];
    const drain = async () => { for (const q of [queue, historyQueue, accountQueue]) await q.drain(); };
    afterEach(async () => {
      await drain();
      worker.resume();
    });

    it('each wait in their own queue, also when all come in one event and Redis loses them', async () => {
      await worker.pause();
      await accept(mixed);
      await until(async () => (await waiting()).join() === '1,2,1');
      const fields = (e: { data: unknown }) =>
        (e.data as { payload: typeof mixed }).payload.entry[0].changes.map((c) => c.field);
      expect((await events()).map(fields)).toEqual([['messages']]);
      expect((await others()).map((e) => [e.kind, fields(e)])).toEqual([
        ['HISTORY', ['history']], ['CONTACTS', ['smb_app_state_sync']], ['ACCOUNT', ['account_update']],
      ]);
      await drain();
      await makeDue();
      await prisma.phoneAppEvent.updateMany({ data: { nextTryAt: new Date(0) } });
      await inbox.sweep();
      await until(async () => (await waiting()).join() === '1,2,1');
    });

    it('a slow answer from Meta about an account does not delay messages', async () => {
      let answer!: (isSettled: boolean) => void;
      const asking = new Promise<boolean>((done) => (answer = done));
      const account = new AccountProcessor(prisma as never, { handleAccountEvent: () => asking } as never, { handleAccountEvent: jest.fn() } as never, inbox, { handleEvent: jest.fn() } as never);
      const slow = new Worker(`${name}-account`, (job) => account.process(job), { connection });
      await accept(mixed);
      await until(async () => (await accountQueue.getActiveCount()) === 1);
      await accept({ object: 'x' });
      await until(async () => (await events()).length === 0); // both live parts are done
      expect(await accountQueue.getActiveCount()).toBe(1);
      answer(true);
      await until(async () => (await others()).every((e) => e.kind !== 'ACCOUNT'));
      await slow.close();
    });

    it('asks Meta once more later when it still calls the number linked', async () => {
      const account = new AccountProcessor(prisma as never, { handleAccountEvent: async () => false } as never, { handleAccountEvent: jest.fn() } as never, inbox, { handleEvent: jest.fn() } as never);
      await accept({ ...mixed, entry: [{ ...mixed.entry[0], changes: [change('account_update')] }] });
      const [{ id: eventId }] = await others();
      const run = (again: boolean) =>
        account.process({ data: { eventId, kind: 'ACCOUNT', again }, attemptsMade: 0, opts: { attempts: 5 } } as never);
      await run(false);
      expect((await others())[0].nextTryAt.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
      await run(true);
      expect(await others()).toEqual([]);
    });

    it('contact lists are kept for 48 hours after connecting at most, also when they keep failing', async () => {
      const HOUR = 60 * 60_000;
      const slug = `inbox${Date.now()}`;
      const { id: organizationId } = await prisma.organization.create({ data: { name: 'O', slug } });
      const startedAt = new Date(Date.now() - 40 * HOUR);
      const number = { displayPhone: '1', displayName: 'N', accessToken: 't', phoneNumberId: slug };
      await prisma.whatsAppNumber.create({
        data: { organizationId, ...number, phoneImport: { create: { organizationId, startedAt } } },
      });
      const contacts = (phone_number_id: string) =>
        accept({ ...mixed, entry: [{ id: '7', changes: [change('smb_app_state_sync', { metadata: { phone_number_id }, state_sync: [] })] }] });
      await contacts(slug);
      await contacts('unknown');
      await accept({ ...mixed, entry: [{ id: '7', changes: [change('history')] }] });
      const left = (await others()).map((e) => Math.round((e.expiresAt.getTime() - Date.now()) / HOUR));
      expect(left.sort((a, b) => a - b)).toEqual([8, 48, 30 * 24]);

      const [{ id: eventId, kind }] = await prisma.phoneAppEvent.findMany({ orderBy: { expiresAt: 'asc' }, take: 1 });
      await inbox.failed({ eventId, kind }, 0);
      await prisma.phoneAppEvent.update({ where: { id: eventId }, data: { expiresAt: new Date(startedAt.getTime()) } });
      expect(await inbox.load({ eventId, kind })).toBeNull();
      await inbox.sweep();
      expect(await prisma.phoneAppEvent.count({ where: { id: eventId } })).toBe(0);
      expect(await prisma.phoneAppEvent.count()).toBe(2);
      await prisma.organization.delete({ where: { id: organizationId } });
    });
  });

  it('stores an event with characters the database refuses', async () => {
    await worker.pause();
    await inbox.accept({ ...event, payload: { text: 'a\0b \ud83d c \\u0000 😀' } } as WebhookEventData);
    expect((await events())[0].data).toMatchObject({ payload: { text: 'ab  c \\u0000 😀' } });
    worker.resume();
    await until(async () => (await events()).length === 0);
  });

  it('accepts events while Redis is down', async () => {
    const noRedis = new Redis({ host: '127.0.0.1', port: 1, maxRetriesPerRequest: null });
    noRedis.on('error', () => undefined);
    const down = new Queue<WebhookJobData>(name, { connection: noRedis });
    down.on('error', () => undefined);
    const started = Date.now();
    await new WebhookInboxService(prisma as never, down as never, down as never, down as never, off).accept(event);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await events()).toHaveLength(1);
    noRedis.disconnect();
  });
});
