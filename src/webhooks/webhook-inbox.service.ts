import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES, type WebhookEventData, type WebhookJobData } from 'src/queues/queue.constants';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SWEEP_EVERY_MS = MINUTE;
const SWEEP_SIZE = 500;
const LONGEST_WAIT_MS = 6 * 60 * MINUTE;
const KEEP_MS = 30 * DAY;

/**
 * Keeps every provider event in PostgreSQL until it has been handled. Providers send an event again
 * only while we have not answered 200, so it must be safe before we answer. Redis only says what to do
 * next: whatever it loses, or gives up on, is queued again from here.
 */
@Injectable()
export class WebhookInboxService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WebhookInboxService.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.WEBHOOK) private readonly queue: Queue<WebhookJobData>,
  ) {}

  onApplicationBootstrap(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Throws when the event could not be saved, so the provider gets an error and sends it again. */
  async accept(data: WebhookEventData): Promise<void> {
    const { id } = await this.prisma.webhookEvent.create({
      data: {
        data: data as unknown as Prisma.InputJsonValue,
        nextTryAt: new Date(Date.now() + MINUTE), // the sweep leaves it alone until then
      },
      select: { id: true },
    });
    this.enqueue(id, false); // not awaited: with Redis down this would hang, and the event is safe
  }

  /** The event, or null when it was already handled. */
  async load(id: string): Promise<{ data: WebhookEventData; failures: number } | null> {
    const event = await this.prisma.webhookEvent.findUnique({ where: { id } });
    return event && { data: event.data as unknown as WebhookEventData, failures: event.failures };
  }

  /** Handled: forget it. The messages in it are stored in their chats by now. */
  async done(id: string): Promise<void> {
    await this.prisma.webhookEvent.deleteMany({ where: { id } });
  }

  /** The queue gave up on it. Try again later, each time waiting longer. */
  async failed(id: string, failures: number): Promise<void> {
    const wait = Math.min(MINUTE * 2 ** failures, LONGEST_WAIT_MS);
    await this.prisma.webhookEvent.updateMany({
      where: { id },
      data: { failures: failures + 1, nextTryAt: new Date(Date.now() + wait) },
    });
  }

  /** Queue what is due again. An event that is still in the queue is not added twice (see jobId). */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const due = await this.prisma.webhookEvent.findMany({
        where: { nextTryAt: { lte: new Date() } },
        orderBy: { receivedAt: 'asc' },
        take: SWEEP_SIZE,
        select: { id: true },
      });
      for (const { id } of due) this.enqueue(id, true);

      // An alarm looks for the words "events are stuck" in this line.
      const stuck = await this.prisma.webhookEvent.count({ where: { failures: { gt: 0 } } });
      if (stuck) this.logger.error(`${stuck} webhook events are stuck and will be tried again`);

      const { count } = await this.prisma.webhookEvent.deleteMany({
        where: { receivedAt: { lt: new Date(Date.now() - KEEP_MS) } },
      });
      if (count) this.logger.error(`Gave up on ${count} webhook events after 30 days`);
    } catch (err) {
      this.logger.error(`Webhook events not checked: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private enqueue(eventId: string, again: boolean): void {
    this.queue
      .add(
        'event',
        { eventId, again },
        // Not kept once finished: a kept job would block adding the same event again.
        { jobId: `event-${eventId}`, removeOnComplete: true, removeOnFail: true },
      )
      .catch((err: Error) => this.logger.warn(`Event ${eventId} not queued yet: ${err.message}`));
  }
}
