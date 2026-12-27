import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PhoneAppEventKind, type Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import type { Env } from 'src/config/env.schema';
import { HOLD_MS } from 'src/conversations/held-names';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  QUEUE_NAMES,
  type SavedEvent,
  type WebhookEventData,
  type WebhookJobData,
} from 'src/queues/queue.constants';
import { cloudChanges, phoneNumberIds, splitByKind } from './cloud-events';
import { playIn } from './messages-without-number';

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
  private readonly queues: Record<PhoneAppEventKind | 'LIVE', Queue<WebhookJobData>>;
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.WEBHOOK) live: Queue<WebhookJobData>,
    @InjectQueue(QUEUE_NAMES.HISTORY) history: Queue<WebhookJobData>,
    @InjectQueue(QUEUE_NAMES.ACCOUNT) account: Queue<WebhookJobData>,
    private readonly config: ConfigService<Env, true>,
  ) {
    this.queues = { LIVE: live, HISTORY: history, CONTACTS: history, ACCOUNT: account };
  }

  onApplicationBootstrap(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Throws when the event could not be saved, so the provider gets an error and sends it again. */
  async accept(event: WebhookEventData): Promise<void> {
    const now = Date.now();
    const nextTryAt = new Date(now + MINUTE); // the sweep leaves it alone until then
    const parts = splitByKind(storable(event));
    const contacts = parts.find((p) => p.kind === PhoneAppEventKind.CONTACTS);
    const contactsExpireAt = contacts && (await this.contactsExpireAt(contacts.data, now));
    const saved = await this.prisma.$transaction(
      parts.map(({ kind, ...part }) => {
        const data = part.data as unknown as Prisma.InputJsonValue;
        const select = { id: true };
        if (!kind) return this.prisma.webhookEvent.create({ data: { data, nextTryAt }, select });
        const expiresAt = (kind === PhoneAppEventKind.CONTACTS && contactsExpireAt) || new Date(now + KEEP_MS);
        return this.prisma.phoneAppEvent.create({ data: { kind, data, nextTryAt, expiresAt }, select });
      }),
    );
    // Not awaited: with Redis down this would hang, and the event is safe.
    saved.forEach(({ id }, i) => this.enqueue({ eventId: id, kind: parts[i].kind }, false));
  }

  /** The event, or null when it was already handled or is too old. */
  async load({ eventId: id, kind }: SavedEvent): Promise<{ data: WebhookEventData; failures: number } | null> {
    const event = kind
      ? await this.prisma.phoneAppEvent.findFirst({ where: { id, expiresAt: { gt: new Date() } } })
      : await this.prisma.webhookEvent.findUnique({ where: { id } });
    return event && { data: event.data as unknown as WebhookEventData, failures: event.failures };
  }

  /** Handled: forget it. The messages in it are stored in their chats by now. */
  async done({ eventId: id, kind }: SavedEvent): Promise<void> {
    if (kind) await this.prisma.phoneAppEvent.deleteMany({ where: { id } });
    else await this.prisma.webhookEvent.deleteMany({ where: { id } });
  }

  /** The queue gave up on it. Try again later, each time waiting longer. */
  async failed(event: SavedEvent, failures: number): Promise<void> {
    await this.postpone(event, Math.min(MINUTE * 2 ** failures, LONGEST_WAIT_MS), failures + 1);
  }

  /** Part of an event is handled: keep only the rest. */
  async replace({ eventId: id, kind }: SavedEvent, event: WebhookEventData): Promise<void> {
    const change = { where: { id }, data: { data: event as unknown as Prisma.InputJsonValue } };
    if (kind) await this.prisma.phoneAppEvent.updateMany(change);
    else await this.prisma.webhookEvent.updateMany(change);
  }

  /** Handle it once more after a while. */
  async postpone({ eventId: id, kind }: SavedEvent, waitMs: number, failures?: number): Promise<void> {
    const change = { where: { id }, data: { failures, nextTryAt: new Date(Date.now() + waitMs) } };
    if (kind) await this.prisma.phoneAppEvent.updateMany(change);
    else await this.prisma.webhookEvent.updateMany(change);
  }

  /** Queue what is due again. An event that is still in the queue is not added twice (see jobId). */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.forgetOld();
      if (this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true })) await playIn(this.prisma);

      const page = {
        orderBy: { receivedAt: 'asc' as const },
        take: SWEEP_SIZE,
        select: { id: true },
      };
      const nextTryAt = { lte: new Date() };
      for (const { id } of await this.prisma.webhookEvent.findMany({ where: { nextTryAt }, ...page })) {
        this.enqueue({ eventId: id }, true);
      }
      // One by one, so that many of one kind do not hide the others.
      for (const kind of Object.values(PhoneAppEventKind)) {
        for (const { id } of await this.prisma.phoneAppEvent.findMany({ where: { kind, nextTryAt }, ...page })) {
          this.enqueue({ eventId: id, kind }, true);
        }
      }

      // An alarm looks for the words "events are stuck" in this line.
      const failing = { where: { failures: { gt: 0 } } };
      const stuck =
        (await this.prisma.webhookEvent.count(failing)) + (await this.prisma.phoneAppEvent.count(failing));
      if (stuck) this.logger.error(`${stuck} webhook events are stuck and will be tried again`);
    } catch (err) {
      this.logger.error(`Webhook events not checked: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private async forgetOld(): Promise<void> {
    const old = await this.prisma.webhookEvent.deleteMany({
      where: { receivedAt: { lt: new Date(Date.now() - KEEP_MS) } },
    });
    if (old.count) this.logger.error(`Gave up on ${old.count} webhook events after 30 days`);
    const setAside = await this.prisma.messageWithoutNumber.deleteMany({
      where: { receivedAt: { lt: new Date(Date.now() - KEEP_MS) } },
    });
    if (setAside.count) this.logger.warn(`Deleted ${setAside.count} messages without a phone number after 30 days`);
    const expired = await this.prisma.phoneAppEvent.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    if (expired.count) this.logger.error(`Gave up on ${expired.count} webhook events from phones: too old`);
  }

  /** A contact list holds people who never wrote, so its event goes as early as HeldPhoneName does. */
  private async contactsExpireAt(event: WebhookEventData, now: number): Promise<Date> {
    const imports = await this.prisma.phoneImport.findMany({
      where: {
        whatsappNumber: { phoneNumberId: { in: phoneNumberIds(cloudChanges(event.payload) ?? []) } },
        startedAt: { gt: new Date(now - HOLD_MS) },
      },
      select: { startedAt: true },
    });
    return new Date(Math.min(now, ...imports.map((i) => i.startedAt.getTime())) + HOLD_MS);
  }

  private enqueue(event: SavedEvent, again: boolean): void {
    this.queues[event.kind ?? 'LIVE']
      .add(
        'event',
        { ...event, again },
        // Not kept once finished: a kept job would block adding the same event again.
        { jobId: `event-${event.eventId}`, removeOnComplete: true, removeOnFail: true },
      )
      .catch((err: Error) => this.logger.warn(`Event ${event.eventId} not queued yet: ${err.message}`));
  }
}

/** PostgreSQL cannot store a zero character or half an emoji. Without them the rest is still readable. */
function storable(event: WebhookEventData): WebhookEventData {
  const json = JSON.stringify(event);
  if (!/\\u0000|\\ud[89a-f]/i.test(json)) return event;
  return JSON.parse(
    json.replace(/(\\\\)|\\u0000|\\ud[89a-f][0-9a-f]{2}/gi, (_, backslash?: string) => backslash ?? ''),
  ) as WebhookEventData;
}
