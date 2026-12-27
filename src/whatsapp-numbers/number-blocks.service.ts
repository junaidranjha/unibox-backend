import {
  BadRequestException,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { WhatsAppProvider, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { setTimeout as sleep } from 'node:timers/promises';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { MetaLimitedError, MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { ACCOUNT_BLOCKED, TOKEN_REFUSED } from 'src/whatsapp/send-error';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { MetaWebhookValue } from 'src/whatsapp/whatsapp.types';
import { Cause } from './number-outages';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SWEEP_EVERY_MS = MINUTE;
const ASK_EVERY_MS = 24 * HOUR;
/** Somebody waits for the end of a block. Also how long we wait when Meta gave no answer. */
const ASK_BLOCKED_EVERY_MS = HOUR;
/** Meta limits how much we may ask, so a few numbers a minute, one after another. */
const AT_ONCE = 5;
const PAUSE_MS = 2000;
/** Pressing "Check again" twice asks Meta once. */
const JUST_ASKED_MS = 30_000;

/** The restriction under which a business cannot answer its customers. The others only limit new chats. */
const NO_ANSWERS = 'RESTRICTED_CUSTOMER_INITIATED_MESSAGING';

/**
 * Whether WhatsApp lets a number send. Meta reports a block in an `account_update` event, or refuses a
 * message because of it, but never says when it was lifted. So every connected Meta number is asked about
 * once a day, and a blocked one every hour. The same question notices an access token that stopped working. The
 * time zone of its account is asked for at the same time.
 */
@Injectable()
export class NumberBlocksService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NumberBlocksService.name);
  private timer?: NodeJS.Timeout;
  private isSweeping = false;
  private pausedUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly whatsapp: WhatsAppService,
    private readonly credentials: CredentialsService,
    private readonly free: FreeRepliesService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /**
   * An `account_update` event about a block. It names an account, so all its numbers are marked, in every
   * workspace. https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update
   */
  async handleAccountEvent(
    entryId: string | undefined,
    unixSeconds: number | undefined,
    value: MetaWebhookValue,
  ): Promise<void> {
    const wabaId = value.waba_info?.waba_id ?? entryId;
    if (!wabaId || typeof wabaId !== 'string') return;
    const at = unixSeconds ? new Date(unixSeconds * 1000) : new Date();
    if (value.event === 'ACCOUNT_RESTRICTION') {
      const found = Array.isArray(value.restriction_info) ? value.restriction_info : [];
      const relevant = found.filter((r) => r?.restriction_type === NO_ANSWERS);
      if (relevant.length === 0) {
        this.logger.warn(`Account ${wabaId} restricted, but it can still answer customers`);
        return;
      }
      const ends = relevant.map((r) => Number(r.expiration)).filter((s) => s > 0);
      await this.markBlocked(wabaId, at, ends.length ? new Date(Math.max(...ends) * 1000) : null);
    }
    if (value.event === 'DISABLED_UPDATE') {
      const state = value.ban_info?.waba_ban_state;
      if (state === 'DISABLE') await this.markBlocked(wabaId, at, null);
      else if (state === 'REINSTATE') {
        for (const number of await this.numbersOf(wabaId)) await this.lift(number, at);
      } else this.logger.warn(`Account ${wabaId}: Meta announced ${state === 'SCHEDULE_FOR_DISABLE' ? 'a block' : 'an unknown change'}`);
    }
  }

  /**
   * WhatsApp refused a message, now or in an event about `waMessageId`. Because of a block, the whole account cannot send.
   * An approved message always costs money, so its refusal says nothing about the free replies.
   */
  async noteRefusal(
    number: WhatsAppNumber,
    code: number | undefined,
    { at = new Date(), waMessageId, isReply = true }: { at?: Date; waMessageId?: string; isReply?: boolean } = {},
  ): Promise<void> {
    if (number.provider !== WhatsAppProvider.META || !number.wabaId) return;
    if (code !== undefined && ACCOUNT_BLOCKED.has(code)) await this.markBlocked(number.wabaId, at);
    if (isReply) await this.free.noteRefusal(number, code, at, waMessageId);
  }

  /** `until` is null for no end, and left out when Meta did not say. */
  private async markBlocked(wabaId: string, at: Date, until?: Date | null): Promise<void> {
    if (until && until.getTime() <= Date.now()) return;
    for (const number of await this.numbersOf(wabaId)) {
      const blocks = { whatsappNumberId: number.id, linkedCause: Cause.BLOCKED };
      // Reports can come late or twice.
      if ((await this.prisma.numberOutage.count({ where: { ...blocks, endedAt: { gte: at } } })) > 0) continue;
      const change = { kind: 'lost', cause: Cause.BLOCKED, at, until } as const;
      if (await this.numbers.recordChange(number, change)) this.logger.warn(`WhatsApp blocked sending from number ${number.id}`);
    }
  }

  private numbersOf(wabaId: string): Promise<WhatsAppNumber[]> {
    return this.prisma.whatsAppNumber.findMany({
      where: { wabaId, provider: WhatsAppProvider.META, isConnected: true },
    });
  }

  /** Meta announced an end that is still ahead. It does not document what it answers until then. */
  private async isBlockedUntilLater({ id }: WhatsAppNumber): Promise<boolean> {
    const where = { whatsappNumberId: id, endedAt: null, linkedCause: Cause.BLOCKED, until: { gt: new Date() } };
    return (await this.prisma.numberOutage.count({ where })) > 0;
  }

  private lift(number: WhatsAppNumber, at = new Date()): Promise<boolean> {
    return this.numbers.recordChange(number, { kind: 'unblocked', at }, [Cause.BLOCKED]);
  }

  // ---------- asking Meta ----------

  async sweep(pauseMs = PAUSE_MS): Promise<void> {
    if (this.isSweeping) return;
    this.isSweeping = true;
    try {
      await this.liftExpired();
      if (Date.now() >= this.pausedUntil) await this.askNext(pauseMs);
    } catch (err) {
      this.logger.error(`Numbers not checked at Meta: ${(err as Error).message}`);
    } finally {
      this.isSweeping = false;
    }
  }

  private async liftExpired(): Promise<void> {
    const expired = await this.prisma.whatsAppNumber.findMany({
      where: { outages: { some: { endedAt: null, linkedCause: Cause.BLOCKED, until: { lte: new Date() } } } },
    });
    for (const number of expired) {
      await this.lift(number);
      // Meta may have made it longer.
      await this.prisma.whatsAppNumber.updateMany({ where: { id: number.id }, data: { metaCheckedAt: null } });
    }
  }

  private async askNext(pauseMs: number): Promise<void> {
    const before = (ms: number) => ({ lte: new Date(Date.now() - ms) });
    const due = await this.prisma.whatsAppNumber.findMany({
      where: {
        provider: WhatsAppProvider.META,
        isActive: true,
        isConnected: true,
        OR: [
          { metaCheckedAt: null },
          { metaCheckedAt: before(ASK_EVERY_MS) },
          {
            metaCheckedAt: before(ASK_BLOCKED_EVERY_MS),
            outages: { some: { endedAt: null, linkedCause: Cause.BLOCKED } },
          },
        ],
      },
      orderBy: { metaCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: AT_ONCE,
    });
    for (const [i, number] of due.entries()) {
      if (i > 0) await sleep(pauseMs);
      if (!(await this.claim(number, new Date()))) continue; // another server asks
      try {
        await this.ask(number);
        await this.askTimeZone(number);
      } catch (err) {
        this.logger.warn(`Number ${number.id} not checked at Meta: ${(err as Error).message}`);
        // A blocked one is asked about again in an hour anyway.
        await this.prisma.whatsAppNumber.updateMany({
          where: { id: number.id, outages: { none: { endedAt: null, linkedCause: Cause.BLOCKED } } },
          data: { metaCheckedAt: new Date(Date.now() - ASK_EVERY_MS + ASK_BLOCKED_EVERY_MS) },
        });
        if (err instanceof MetaLimitedError && err.isForAll) {
          this.pausedUntil = Date.now() + HOUR;
          return;
        }
      }
    }
  }

  /** It decides when the free replies of the month start again. Somebody can change it at Meta. */
  private async askTimeZone(number: WhatsAppNumber): Promise<void> {
    if (!number.wabaId) return;
    try {
      await this.free.noteTimeZone(number, await this.whatsapp.timeZoneAtMeta(number.wabaId, this.credentials.decrypt(number.accessToken)));
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err; // no answer: ask again in an hour
      // Until Meta tells it, the free replies are not counted. An access token can lack the permission.
      this.logger.warn(`Meta did not tell the time zone of an account: code ${err.code ?? '-'}/${err.subcode ?? '-'}`);
    }
  }

  private async claim({ id, metaCheckedAt }: WhatsAppNumber, now: Date): Promise<boolean> {
    const where: Prisma.WhatsAppNumberWhereInput = { id, metaCheckedAt };
    return (await this.prisma.whatsAppNumber.updateMany({ where, data: { metaCheckedAt: now } })).count > 0;
  }

  /** Somebody who can repair it wants to know now. Throws when Meta does not answer. */
  async checkAgain(organizationId: string, id: string): Promise<void> {
    const number = await this.numbers.getEntity(organizationId, id);
    if (number.provider !== WhatsAppProvider.META || !number.isConnected) {
      throw new BadRequestException('This number cannot be checked here');
    }
    if (number.metaCheckedAt && Date.now() - number.metaCheckedAt.getTime() < JUST_ASKED_MS) return;
    await this.ask(number);
    await this.claim(number, new Date());
  }

  /** Throws a ServiceUnavailableException when Meta does not answer. */
  private async ask(number: WhatsAppNumber): Promise<void> {
    const at = new Date();
    let health: Awaited<ReturnType<WhatsAppService['sendingHealthAtMeta']>>;
    try {
      health = await this.whatsapp.sendingHealthAtMeta(number.phoneNumberId, this.credentials.decrypt(number.accessToken));
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      if (err.code === TOKEN_REFUSED) await this.numbers.tokenRefused(number);
      // Any other refusal does not say that something is wrong with the number.
      return;
    }
    // Meta accepts the access token.
    await this.numbers.recordChange(number, { kind: 'back', at, fetching: false }, [Cause.ACCESS]);
    if (!health) return;
    const isAccountBlocked = health.codes.some((code) => ACCOUNT_BLOCKED.has(code));
    if (!health.canSend && isAccountBlocked) await this.noteRefusal(number, health.codes.find((c) => ACCOUNT_BLOCKED.has(c)), { at });
    else if (health.canSend && !isAccountBlocked && (health.isUnlimited || !(await this.isBlockedUntilLater(number)))) {
      await this.lift(number, at);
    } else this.logger.warn(`Number ${number.id}: Meta reports ${health.canSend ? 'limits' : 'that it cannot send'}, codes ${health.codes.join(', ') || '-'}`);
  }
}

