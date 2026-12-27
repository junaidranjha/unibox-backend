import {
  ConflictException,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApprovedWarning, Role, WhatsAppProvider, type ApprovedAccount, type ApprovedMessage, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaLimitedError, MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { TOKEN_REFUSED } from 'src/whatsapp/send-error';
import type { MetaWebhookValue } from 'src/whatsapp/whatsapp.types';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { ApprovedNewsDto } from './approved-message.dto';
import {
  afterCategoryEvent,
  afterRead,
  afterStatusEvent,
  isAdvertising,
  isNews,
  isVisible,
  nextRead,
  stateOf,
  whenAllAreAds,
  whenNotListed,
  whileAllAreAds,
} from './state';
import { activeWarning, afterAccountEvent } from './warnings';

const MINUTE = 60_000;
const SWEEP_EVERY_MS = MINUTE;
const READ_AFTER_EVENT_MS = 10 * MINUTE;
const READ_AGAIN_MS = 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const NOT_CONNECTED = 'None of these numbers is connected to WhatsApp. Connect one again, then try again.';

/** This access token may not do this. For an account that it cannot see, Meta says "does not exist" (33). */
export const lacksRight = (err: unknown): boolean =>
  err instanceof MetaRefusedError && ([3, 10, 200].includes(err.code ?? 0) || (err.code === 100 && err.subcode === 33));

export type AccountKey = Pick<ApprovedAccount, 'organizationId' | 'wabaId'>;

/** When Meta says something happened, never in the future. */
const timeOf = (unixSeconds: number | undefined): Date =>
  unixSeconds && unixSeconds > 0 ? new Date(Math.min(unixSeconds * 1000, Date.now())) : new Date();

/**
 * Keeps approved messages as Meta has them: through its events, and by reading its list every day, because
 * events can get lost. The same Meta account can be in two workspaces. Each reads with its own access
 * token and changes only its own rows.
 */
@Injectable()
export class ApprovedSyncService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ApprovedSyncService.name);
  private timer?: NodeJS.Timeout;
  private isSweeping = false;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
    private readonly credentials: CredentialsService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly realtime: RealtimeGateway,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.isOn) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  get isOn(): boolean {
    return this.config.get('APPROVED_MESSAGES_ENABLED', { infer: true });
  }

  /** An event of Meta about a template or its account. Templates that were not made here are left alone. */
  async handleEvent(field: string, wabaId: string, time: number | undefined, value: MetaWebhookValue): Promise<void> {
    if (this.isOn && wabaId && field === 'account_update') return this.handleWarning(wabaId, time, value);
    if (this.isOn && wabaId && field === 'business_capability_update') {
      // Meta documents several forms of this one, so its answer to a question is what counts.
      await this.prisma.approvedAccount.updateMany({ where: { wabaId }, data: { limitReadAt: null, nextReadAt: new Date() } });
      return;
    }
    const isStatus = field === 'message_template_status_update';
    if (!this.isOn || (!isStatus && field !== 'template_category_update') || !wabaId) return;
    const { message_template_id: metaId, message_template_name: metaName } = value;
    const known = [metaId ? { metaId: String(metaId) } : null, metaName ? { metaName: String(metaName) } : null];
    const same = known.filter((v) => v !== null);
    if (same.length === 0) return;
    const at = timeOf(time);

    // Every workspace that has it. Names are made up here and never used twice, so they are as good as the
    // id, which is not known yet when the event overtakes Meta's answer.
    const messages = await this.prisma.approvedMessage.findMany({ where: { wabaId, OR: same } });
    for (const { id } of messages) {
      await this.change(id, (m) => (isStatus ? afterStatusEvent(m, value, at) : afterCategoryEvent(m, value, at)));
    }
    for (const organizationId of new Set(messages.map((m) => m.organizationId))) {
      await this.readBefore({ organizationId, wabaId }, new Date(Date.now() + READ_AFTER_EVENT_MS));
    }
  }

  /** Meta says that messages of this account were sent as the wrong, cheaper kind. */
  private async handleWarning(wabaId: string, time: number | undefined, value: MetaWebhookValue): Promise<void> {
    const at = timeOf(time);
    for (const account of await this.prisma.approvedAccount.findMany({ where: { wabaId } })) {
      const change = afterAccountEvent(account, value, at);
      if (!change) continue;
      const { organizationId } = account;
      // Its messages may have become advertising at once, without an event for each.
      const nextReadAt = change.warning === ApprovedWarning.WARNED ? undefined : new Date();
      await this.prisma.approvedAccount.updateMany({ where: { organizationId, wabaId }, data: { ...change, nextReadAt } });
      if (change.warning === ApprovedWarning.SUSPENDED) {
        // They cost more from this moment, and Meta's list can say so later.
        const messages = await this.prisma.approvedMessage.findMany({ where: { organizationId, wabaId }, select: { id: true } });
        for (const { id } of messages) await this.change(id, (m) => whenAllAreAds(m, at));
      }
      await this.announce({ organizationId, wabaId });
    }
  }

  /** Read Meta's list by this time, or earlier when that was already planned. */
  async readBefore({ organizationId, wabaId }: AccountKey, nextReadAt: Date, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    await db.approvedAccount.updateMany({
      where: { organizationId, wabaId, nextReadAt: { gt: nextReadAt } },
      data: { nextReadAt },
    });
  }

  /** Read the accounts that are due. */
  async sweep(): Promise<void> {
    if (this.isSweeping || !this.isOn) return;
    this.isSweeping = true;
    try {
      const due = await this.prisma.approvedAccount.findMany({
        where: { nextReadAt: { lte: new Date() } },
        orderBy: { nextReadAt: 'asc' },
        take: 100,
      });
      for (const account of due) {
        const { organizationId, wabaId, nextReadAt } = account;
        // Only one server reads it. If that one stops halfway, it is due again later.
        const { count } = await this.prisma.approvedAccount.updateMany({
          where: { organizationId, wabaId, nextReadAt },
          data: { nextReadAt: new Date(Date.now() + READ_AGAIN_MS) },
        });
        if (count === 0) continue;
        try {
          await this.read(account);
        } catch (err) {
          this.logger.warn(`Approved messages of account ${wabaId} not read: ${(err as Error).message}`);
          // Only a person can help: connect a number, or make a better token. Opening the page asks sooner.
          if (err instanceof ConflictException || lacksRight(err)) {
            await this.prisma.approvedAccount.updateMany({
              where: { organizationId, wabaId },
              data: { nextReadAt: new Date(Date.now() + DAY) },
            });
          }
          if (err instanceof MetaLimitedError) break; // it wants fewer requests, so the others wait too
        }
      }
    } catch (err) {
      this.logger.error(`Approved messages not read: ${(err as Error).message}`);
    } finally {
      this.isSweeping = false;
    }
  }

  /** WhatsApp refused a message for a reason that we should have known. */
  async readSoon({ organizationId, wabaId }: Pick<WhatsAppNumber, 'organizationId' | 'wabaId'>): Promise<void> {
    if (wabaId) await this.readBefore({ organizationId, wabaId }, new Date());
  }

  /** Ask Meta how many people a day this account may write to first. What we knew stays when it does not say. */
  async readLimit({ organizationId, wabaId }: AccountKey): Promise<void> {
    try {
      const limit = await this.withToken({ organizationId, wabaId }, (token, number) =>
        this.whatsapp.metaLimitOf(wabaId, number.phoneNumberId, token),
      );
      await this.prisma.approvedAccount.updateMany({
        where: { organizationId, wabaId },
        data: { limitReadAt: new Date(), dailyLimit: limit?.perDay ?? undefined, businessId: limit?.businessId ?? undefined },
      });
    } catch (err) {
      this.logger.warn(`Daily limit of account ${wabaId} not read: ${(err as Error).message}`);
      await this.prisma.approvedAccount.updateMany({ where: { organizationId, wabaId }, data: { limitReadAt: new Date() } });
    }
  }

  /** Compare our messages with Meta's list. Throws when Meta did not give it. */
  async read(account: ApprovedAccount): Promise<void> {
    const { organizationId, wabaId, lastReadAt } = account;
    const load = (): Promise<ApprovedMessage[]> =>
      this.prisma.approvedMessage.findMany({ where: { organizationId, wabaId, metaName: { not: null } } });
    const messages = await load();
    const startedAt = new Date();
    const where = { organizationId_wabaId: { organizationId, wabaId } };
    const planned = await this.prisma.approvedAccount.findUnique({ where, select: { nextReadAt: true } });
    if (messages.length > 0) {
      const list = await this.withToken({ organizationId, wabaId }, (token) => this.whatsapp.metaTemplatesOf(wabaId, token));
      if (list) {
        for (const message of messages) {
          const found = list.templates.find((t) => (message.metaId ? t.id === message.metaId : t.name === message.metaName));
          if (!found && !list.isComplete) continue;
          // What changed meanwhile, through an event or a person, is newer than the list.
          await this.change(message.id, (m) =>
            m.updatedAt.getTime() !== message.updatedAt.getTime()
              ? null
              : found ? afterRead(m, found, startedAt, lastReadAt) : whenNotListed(m, startedAt),
          );
          if (message.oldMetaId && message.metaId) await this.forgetOld(message);
        }
      }
    }
    if (messages.length > 0) await this.readLimit({ organizationId, wabaId });
    const nextReadAt = nextRead(await load(), new Date());
    await this.prisma.approvedAccount.updateMany({ where: { organizationId, wabaId }, data: { lastReadAt: startedAt } });
    // An event that came meanwhile can ask for the next reading earlier.
    if (planned) await this.prisma.approvedAccount.updateMany({ where: { organizationId, wabaId, nextReadAt: planned.nextReadAt }, data: { nextReadAt } });
  }

  /**
   * Change one message to what `next` makes of it, and tell the people who see it. Tried again when
   * somebody else changed it at the same moment, so nothing is lost.
   */
  async change(id: string, next: (m: ApprovedMessage) => Partial<ApprovedMessage> | null): Promise<void> {
    const account = await this.prisma.approvedMessage.findUnique({ where: { id }, select: { organizationId: true, wabaId: true } });
    if (!account) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const done = await this.prisma.$transaction(async (tx) => {
        // A suspension of the account waits for this, or is seen here. So it holds for every message (see handleWarning).
        await tx.$queryRaw`SELECT 1 FROM "ApprovedAccount" WHERE "organizationId" = ${account.organizationId} AND "wabaId" = ${account.wabaId} FOR SHARE`;
        const [about, before] = await Promise.all([
          tx.approvedAccount.findUnique({ where: { organizationId_wabaId: account } }),
          tx.approvedMessage.findUnique({ where: { id } }),
        ]);
        const now = new Date();
        const isSuspended = !!about && activeWarning(about, now)?.kind === ApprovedWarning.SUSPENDED;
        const asked = before && next(before);
        const change = asked && isSuspended ? whileAllAreAds(before, asked, now) : asked;
        if (!before || !change || !isNews(before, change)) return {};
        const { count } = await tx.approvedMessage.updateMany({
          where: { id, updatedAt: before.updatedAt },
          // Always later than before, also within the same millisecond: it says which version this is.
          data: { ...change, examples: undefined, updatedAt: new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1)) },
        });
        return count === 0 ? null : { before, change };
      });
      if (!done) continue;
      const { before, change } = done;
      if (before && isVisible(before, change)) await this.tell(before, { ...before, ...change });
      return;
    }
    throw new Error(`Approved message ${id} keeps changing`);
  }

  /** People's screens follow. When Meta changed what it is, owners and admins also hear which one. */
  async tell(before: ApprovedMessage | null, after: ApprovedMessage): Promise<void> {
    const { id, name } = after;
    const now = new Date();
    const state = stateOf(after, now);
    const was = before ? stateOf(before, now) : state;
    await this.announce(after, was === state ? undefined : { id, name, was, state, isAdvertising: isAdvertising(after, now) });
  }

  private async announce({ organizationId, wabaId }: AccountKey, news?: ApprovedNewsDto): Promise<void> {
    try {
      const [managers, numbers] = await Promise.all([
        this.prisma.membership.findMany({
          where: { organizationId, role: { in: [Role.OWNER, Role.ADMIN] } },
          select: { userId: true },
        }),
        this.prisma.whatsAppNumber.findMany({ where: { organizationId, wabaId }, select: { id: true } }),
      ]);
      const bosses = managers.map((m) => m.userId);
      const viewers = await Promise.all(numbers.map((n) => this.realtime.numberViewers(organizationId, n.id)));
      this.realtime.emitApprovedUpdated(organizationId, bosses, news);
      this.realtime.emitApprovedUpdated(organizationId, [...new Set(viewers.flat())].filter((v) => !bosses.includes(v)));
    } catch (err) {
      this.logger.error(`Nobody was told about approved messages of account ${wabaId}: ${(err as Error).message}`);
    }
  }

  /** The new template is at Meta, so the one before it can go. Tried again with the next read. */
  async forgetOld(m: ApprovedMessage): Promise<void> {
    const { id, organizationId, wabaId, oldMetaId, oldMetaName } = m;
    if (!oldMetaId || !oldMetaName) return;
    try {
      await this.withToken(m, (token) => this.whatsapp.deleteMetaTemplate(wabaId, token, oldMetaId, oldMetaName));
    } catch (err) {
      this.logger.warn(`Old template of approved message ${id} not deleted: ${(err as Error).message}`);
      // Any other refusal means that it is gone, or never will be.
      if (!(err instanceof MetaRefusedError) || lacksRight(err)) return;
    }
    await this.prisma.approvedMessage.updateMany({
      where: { id, organizationId, oldMetaId },
      data: { oldMetaId: null, oldMetaName: null },
    });
  }

  /**
   * Ask Meta with the access token of one of the account's numbers in this workspace. The next number is tried
   * only after a refusal that is about the token, so nothing is done twice.
   */
  async withToken<T>({ organizationId, wabaId }: AccountKey, ask: (token: string, number: WhatsAppNumber) => Promise<T>): Promise<T> {
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: {
        organizationId,
        wabaId,
        provider: WhatsAppProvider.META,
        OR: [{ isConnected: true }, { onPhoneApp: false }], // a disconnected phone app also ended the access
      },
      orderBy: [{ isConnected: 'desc' }, { createdAt: 'desc' }],
    });
    let refusal: unknown;
    for (const number of numbers) {
      try {
        return await ask(this.credentials.decrypt(number.accessToken), number);
      } catch (err) {
        if (lacksRight(err)) refusal = err;
        else if (err instanceof MetaRefusedError && err.code === TOKEN_REFUSED) await this.numbers.tokenRefused(number);
        else throw err;
      }
    }
    throw refusal ?? new ConflictException(NOT_CONNECTED);
  }
}
