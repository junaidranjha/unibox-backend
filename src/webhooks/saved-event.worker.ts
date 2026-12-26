import { WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import type { Job } from 'bullmq';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { WebhookEventData, WebhookJobData } from 'src/queues/queue.constants';
import { cloudProviders, onlyNumbers, phoneNumberIds, type CloudChange } from './cloud-events';
import type { WebhookInboxService } from './webhook-inbox.service';

export interface Attempt {
  /** An earlier attempt may have stored a message and then failed, so this one finishes its work. */
  isRetry: boolean;
  isLast: boolean;
}

/** What is left to do after handling an event. */
export interface Rest {
  /** Handle the whole event once more after this time. */
  onceMoreInMs?: number;
  /** Numbers in the event that we do not have. Everything about the others is done. */
  unknownNumbers?: string[];
}

/** Handles provider events that WebhookInboxService keeps until they are done. */
export abstract class SavedEventWorker extends WorkerHost {
  protected readonly logger = new Logger(this.constructor.name);
  protected abstract readonly prisma: PrismaService;
  protected abstract readonly inbox: WebhookInboxService;

  protected abstract handle(event: WebhookEventData, attempt: Attempt): Promise<Rest | void>;

  async process(job: Job<WebhookJobData>): Promise<void> {
    const isLast = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    if (!('eventId' in job.data)) {
      await this.handle(job.data, { isRetry: job.attemptsMade > 0, isLast });
      return;
    }

    const { again, ...saved } = job.data;
    const event = await this.inbox.load(saved);
    if (!event) return;
    let rest: Rest;
    try {
      rest = (await this.handle(event.data, { isRetry: again || job.attemptsMade > 0, isLast: again || isLast })) ?? {};
      if (rest.unknownNumbers?.length && !again && !isLast) {
        // Meta may be a moment ahead of us with a new number, so try only that part again. The rest is
        // done, and later events of those numbers can go on.
        await this.inbox.replace(saved, onlyNumbers(event.data, rest.unknownNumbers));
        throw new Error(`Numbers not known yet: ${rest.unknownNumbers.join(', ')}`);
      }
    } catch (err) {
      if (isLast) {
        // If this fails too, the event is still due, so the next sweep queues it.
        await this.inbox.failed(saved, event.failures).catch(() => undefined);
      }
      throw err;
    }
    if (rest.onceMoreInMs && !again) await this.inbox.postpone(saved, rest.onceMoreInMs);
    else await this.inbox.done(saved);
  }

  /**
   * The numbers an event in Meta's format is for, ignoring those its source has no authority over.
   * `unknown` holds the ids of numbers that Meta may just have added, for Rest.unknownNumbers.
   */
  protected async numbersOf(
    changes: CloudChange[],
    source: Parameters<typeof cloudProviders>[0],
    providers = cloudProviders(source),
  ): Promise<{ numbers: Map<string, WhatsAppNumber>; unknown: string[] }> {
    const ids = phoneNumberIds(changes);
    if (ids.length === 0) return { numbers: new Map(), unknown: [] };
    const found = await this.prisma.whatsAppNumber.findMany({ where: { phoneNumberId: { in: ids } } });
    const numbers = new Map(found.map((n) => [n.phoneNumberId, n]));
    for (const id of ids) {
      const number = numbers.get(id);
      if (!number) this.logger.warn(`Webhook for unknown phoneNumberId=${id}`);
      else if (!this.mayActFor(number, providers)) numbers.delete(id);
    }
    const unknown = source === WhatsAppProvider.META ? ids.filter((id) => !found.some((n) => n.phoneNumberId === id)) : [];
    return { numbers, unknown };
  }

  protected mayActFor(number: WhatsAppNumber, providers: WhatsAppProvider[]): boolean {
    if (providers.includes(number.provider)) return true;
    this.logger.warn(
      `Dropped webhook for ${number.provider} number ${number.id}: source may only act for ${providers.join(', ')}`,
    );
    return false;
  }
}
