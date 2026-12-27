import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ImportState, OutageResult, Prisma, WhatsAppProvider, type PhoneImport, type WhatsAppNumber } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { hiddenKey } from 'src/conversations/hidden-number';
import { emptyHold, HOLD_MS, shortenHold } from 'src/conversations/held-names';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { MetaContactChange, PhoneAppSync } from 'src/whatsapp/whatsapp.types';
import { missedMessages, recordImportResult, type Missed } from './number-outages';

/** The year 9999: later times cannot be stored. */
export const LAST_SECOND = 253_402_300_800;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SWEEP_EVERY_MS = MINUTE;
/** Nobody else asks for this number meanwhile. Longer than both requests can take. */
const CLAIM_MS = 5 * MINUTE;
const LONGEST_WAIT_MS = 60 * MINUTE;
/** Refused this often, over about three hours, means it is not going to work. */
const MAX_ATTEMPTS = 8;
/** Nothing new for this long means Meta has stopped. */
const STALLED_AFTER_MS = DAY;
/** Copying the chats of a QR number takes less than this. */
const QR_FETCH_MS = 2 * 60 * MINUTE;
const UPSERT_SIZE = 1000;
/** More chats than this at once, and the app loads its lists again instead. */
export const MAX_PUBLISHED = 50;
/** Meta may still send older chats. */
const UNFINISHED: ImportState[] = [ImportState.WAITING, ImportState.REQUESTED, ImportState.RUNNING];

interface PhoneName {
  waId: string;
  name: string | null; // null: removed from the phone
  changedAt: Date;
}

/**
 * Follows what Meta copies from the phone of a number that is used next to the WhatsApp Business app: the
 * saved names, then the older chats. Meta takes one request for each, within 24 hours of connecting,
 * and then sends everything as webhooks (see HistoryProcessor).
 */
@Injectable()
export class PhoneImportService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PhoneImportService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly realtime: RealtimeGateway,
    private readonly credentials: CredentialsService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Ask again where asking failed, and notice when Meta has stopped sending. */
  async sweep(): Promise<void> {
    // First and on its own: names must be deleted in time, whatever goes wrong with an import.
    try {
      const expired = { where: { expiresAt: { lte: new Date() } } };
      await this.prisma.heldPhoneName.deleteMany(expired);
      await this.prisma.deletedMessageId.deleteMany(expired);
      await this.prisma.earlyReaction.deleteMany(expired);
    } catch (err) {
      this.logger.error(`Expired names and reactions not deleted: ${(err as Error).message}`);
    }
    try {
      const due = await this.prisma.phoneImport.findMany({
        where: { nextTryAt: { lte: new Date() } },
        select: { whatsappNumberId: true },
        take: 100,
      });
      for (const { whatsappNumberId } of due) await this.ask(whatsappNumberId);

      const quietSince = new Date(Date.now() - STALLED_AFTER_MS);
      const stalled = await this.prisma.phoneImport.findMany({
        where: {
          historyState: { in: [ImportState.REQUESTED, ImportState.RUNNING] },
          startedAt: { lt: quietSince },
          OR: [{ lastEventAt: null }, { lastEventAt: { lt: quietSince } }],
        },
        take: 100,
      });
      for (const state of stalled) {
        await this.save(state, { historyState: ImportState.STALLED, finishedAt: new Date() });
        await recordImportResult(this.prisma, state.whatsappNumberId);
        await emptyHold(this.prisma, state.whatsappNumberId);
        this.realtime.emitNumberUpdated(state.organizationId, state.whatsappNumberId);
      }
      await this.giveUpOnQr();
    } catch (err) {
      this.logger.error(`Phone imports not checked: ${(err as Error).message}`);
    }
  }

  /** The server stopped while it copied the chats of a QR number. Nobody goes on with that. */
  private async giveUpOnQr(): Promise<void> {
    const stuck = await this.prisma.numberOutage.findMany({
      where: {
        result: OutageResult.FETCHING,
        endedAt: { lt: new Date(Date.now() - QR_FETCH_MS) },
        whatsappNumber: { provider: WhatsAppProvider.UNOFFICIAL },
      },
      take: 100,
    });
    for (const { id, organizationId, whatsappNumberId } of stuck) {
      await this.prisma.numberOutage.updateMany({
        where: { id, result: OutageResult.FETCHING },
        data: { result: OutageResult.NOTHING },
      });
      this.realtime.emitNumberUpdated(organizationId, whatsappNumberId);
    }
  }

  /** Ask Meta for what was not asked yet: names first, as Meta requires, then the older chats. */
  async ask(whatsappNumberId: string): Promise<void> {
    const now = Date.now();
    const { count } = await this.prisma.phoneImport.updateMany({
      where: { whatsappNumberId, nextTryAt: { lte: new Date(now) } },
      data: { nextTryAt: new Date(now + CLAIM_MS), attempts: { increment: 1 } },
    });
    if (count === 0) return; // someone else is asking, or there is nothing to ask
    const row = await this.prisma.phoneImport.findUnique({
      where: { whatsappNumberId },
      include: { whatsappNumber: true },
    });
    if (!row) return;
    const { whatsappNumber: number, ...state } = row;
    if (!number.isConnected) {
      await this.save(state, { nextTryAt: null });
      return;
    }

    const over = state.startedAt.getTime() < now - DAY;
    const namesSettled = await this.askFor(number, state, 'contacts', over);
    const settled = namesSettled && (await this.askFor(number, state, 'history', over));
    const wait = Math.min(MINUTE * 2 ** (state.attempts - 1), LONGEST_WAIT_MS);
    await this.save(state, { nextTryAt: settled ? null : new Date(Date.now() + wait) });
    this.realtime.emitNumberUpdated(number.organizationId, number.id);
  }

  /** The number is linked again without a new signup, so go on with the import that had started. */
  async resume({ id: whatsappNumberId }: WhatsAppNumber): Promise<void> {
    const state = await this.prisma.phoneImport.findUnique({ where: { whatsappNumberId } });
    if (!state) return;
    const holdUntil = new Date(state.startedAt.getTime() + HOLD_MS);
    if (UNFINISHED.includes(state.historyState) && holdUntil > new Date()) await this.save(state, { holdUntil });
    if (state.contactsState !== ImportState.WAITING && state.historyState !== ImportState.WAITING) return;
    await this.save(state, { nextTryAt: new Date() });
    await this.ask(whatsappNumberId);
  }

  /** Returns false when it should be tried again later. */
  private async askFor(
    number: WhatsAppNumber,
    state: PhoneImport,
    part: 'contacts' | 'history',
    over: boolean,
  ): Promise<boolean> {
    const field = `${part}State` as const;
    if (state[field] !== ImportState.WAITING) return true;
    // Its events can come before Meta's answer, so only a part that is still waiting changes state.
    const settle = async (data: Prisma.PhoneImportUpdateManyMutationInput): Promise<void> => {
      await this.prisma.phoneImport.updateMany({
        where: { whatsappNumberId: number.id, startedAt: state.startedAt, [field]: ImportState.WAITING },
        data,
      });
    };
    const giveUp = async (): Promise<true> => {
      await settle({ [field]: ImportState.FAILED, ...(part === 'history' ? { finishedAt: new Date() } : {}) });
      if (part === 'history') {
        await recordImportResult(this.prisma, number.id);
        await emptyHold(this.prisma, number.id);
      }
      return true;
    };
    if (over) return giveUp();
    const what: PhoneAppSync = part === 'contacts' ? 'smb_app_state_sync' : 'history';
    try {
      const requestId = await this.whatsapp.requestPhoneAppSync(
        number.phoneNumberId,
        this.credentials.decrypt(number.accessToken),
        what,
      );
      await this.prisma.phoneImport.updateMany({
        where: { whatsappNumberId: number.id, startedAt: state.startedAt },
        data: { [`${part}RequestId`]: requestId },
      });
      await settle({ [field]: ImportState.REQUESTED });
      return true;
    } catch (err) {
      this.logger.warn(`Import (${part}) of number ${number.id} not requested: ${(err as Error).message}`);
      if (!(err instanceof MetaRefusedError) || state.attempts < MAX_ATTEMPTS) return false;
      return giveUp();
    }
  }

  /** Not when the number was connected again meanwhile: that started a new import. */
  private async save(state: PhoneImport, data: Prisma.PhoneImportUpdateManyMutationInput): Promise<void> {
    await this.prisma.phoneImport.updateMany({
      where: { whatsappNumberId: state.whatsappNumberId, startedAt: state.startedAt },
      data,
    });
  }

  // ---------- what arrived ----------

  /** Which of the messages that this import brings are new to the team. */
  async missedMessages(number: WhatsAppNumber): Promise<Missed> {
    const current = await this.prisma.phoneImport.findUnique({
      where: { whatsappNumberId: number.id },
      select: { startedAt: true },
    });
    return missedMessages(this.prisma, number.id, number.linkChangedAt ?? number.createdAt, current?.startedAt);
  }

  /**
   * Pieces arrive in any order and more than once, so the progress only ever goes up, messages are
   * counted where they are stored, and what is left out is remembered per piece. Meta ends with 100.
   */
  async recordHistory(
    { id, organizationId }: WhatsAppNumber,
    piece: { key: string; skipped: number; progress: number },
  ): Promise<void> {
    const progress = Math.min(100, Math.max(0, Math.round(piece.progress) || 0));
    const pieces = piece.skipped ? { [piece.key]: piece.skipped } : {};
    const now = new Date();
    await this.prisma.$executeRaw`
      UPDATE "PhoneImport" i SET
        "messages" = (
          SELECT count(*) FROM "Message" m JOIN "Conversation" v ON v."id" = m."conversationId"
          WHERE v."whatsappNumberId" = i."whatsappNumberId" AND m."importedAt" >= i."startedAt"),
        "pieces" = i."pieces" || ${pieces}::jsonb,
        "skippedMessages" = (
          SELECT COALESCE(SUM(p."value"::int), 0) FROM jsonb_each_text(i."pieces" || ${pieces}::jsonb) p),
        "historyState" = (CASE WHEN GREATEST("progress", ${progress}) >= 100 THEN 'DONE' ELSE 'RUNNING' END)::"ImportState",
        "finishedAt" = CASE WHEN GREATEST("progress", ${progress}) >= 100 THEN COALESCE("finishedAt", ${now}) END,
        "progress" = GREATEST("progress", ${progress}),
        "lastEventAt" = ${now}
      WHERE "whatsappNumberId" = ${id}`;
    await recordImportResult(this.prisma, id);
    if (progress >= 100) await shortenHold(this.prisma, id);
    this.realtime.emitNumberUpdated(organizationId, id);
  }

  /** The customer chose not to share older chats while connecting. */
  async recordDeclined({ id, organizationId }: WhatsAppNumber): Promise<void> {
    await this.prisma.phoneImport.updateMany({
      where: { whatsappNumberId: id, historyState: { not: ImportState.DONE } },
      data: { historyState: ImportState.DECLINED, finishedAt: new Date(), lastEventAt: new Date() },
    });
    await recordImportResult(this.prisma, id);
    await emptyHold(this.prisma, id);
    this.realtime.emitNumberUpdated(organizationId, id);
  }

  /**
   * Names added, changed or removed on the phone, both at the start and later. Events can come twice and
   * in any order: per person the latest change wins. Names people set in ingeniousTrio are kept elsewhere
   * (Contact.name) and go first.
   */
  async applyContacts(number: WhatsAppNumber, changes: MetaContactChange[]): Promise<void> {
    const latest = new Map<string, { name: string | null; changedAt: Date }>();
    const known = await this.prisma.conversation.findMany({
      where: { organizationId: number.organizationId, customerUserId: { in: changes.flatMap((c) => c?.contact?.user_id ?? []) } },
      select: { customerUserId: true, contact: { select: { waId: true } } },
    });
    const keyOf = (userId: string | undefined): string | undefined =>
      userId && (known.find((c) => c.customerUserId === userId)?.contact.waId ?? hiddenKey(userId));
    for (const { type, action, contact, metadata } of changes.filter(Boolean)) {
      const waId = String(contact?.phone_number ?? '').replace(/\D/g, '') || keyOf(contact?.user_id);
      if (type !== 'contact' || !waId) continue;
      const name = String(contact?.full_name || contact?.first_name || '').trim().slice(0, 200);
      const seconds = Number(metadata?.timestamp);
      const changedAt = new Date(seconds > 0 && seconds < LAST_SECOND ? seconds * 1000 : 0);
      const known = latest.get(waId);
      if (known && known.changedAt > changedAt) continue;
      latest.set(waId, { name: action === 'remove' ? null : name || null, changedAt });
    }

    const entries = [...latest].map(([waId, entry]) => ({ waId, ...entry }));
    const changed: string[] = [];
    for (let i = 0; i < entries.length; i += UPSERT_SIZE) {
      const some = entries.slice(i, i + UPSERT_SIZE);
      // In this order: a chat that starts in between finds the name waiting.
      await this.hold(number, some);
      changed.push(...(await this.rename(number, some)));
    }
    const { count } = await this.prisma.phoneImport.updateMany({
      where: { whatsappNumberId: number.id, contactsState: { not: ImportState.DONE } },
      data: { contactsState: ImportState.DONE },
    });
    for (const id of changed.slice(0, MAX_PUBLISHED)) await this.conversations.publish(id);
    // The app loads its lists again after this.
    if (count || changed.length > MAX_PUBLISHED) this.realtime.emitNumberUpdated(number.organizationId, number.id);
  }

  /** Keep names for chats that may still come. Does nothing once the hold is closed (see held-names.ts). */
  private async hold({ id, organizationId }: WhatsAppNumber, names: PhoneName[]): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // The lock makes emptying the hold wait for these names, so it cannot miss them.
      const [open] = await tx.$queryRaw<{ holdUntil: Date }[]>`
        SELECT "holdUntil" FROM "PhoneImport"
        WHERE "whatsappNumberId" = ${id} AND "holdUntil" > ${new Date()} FOR SHARE`;
      if (!open) return;
      const rows = names.map(
        (n) => Prisma.sql`(${id}, ${n.waId}, ${organizationId}, ${n.name}, ${n.changedAt}, ${open.holdUntil})`,
      );
      await tx.$executeRaw`
        INSERT INTO "HeldPhoneName" ("whatsappNumberId", "waId", "organizationId", "name", "changedAt", "expiresAt")
        VALUES ${Prisma.join(rows)}
        ON CONFLICT ("whatsappNumberId", "waId") DO UPDATE
          SET "name" = EXCLUDED."name", "changedAt" = EXCLUDED."changedAt"
          WHERE "HeldPhoneName"."changedAt" <= EXCLUDED."changedAt"`;
    });
  }

  /** Update people who have a chat. Returns the chats whose name is now another one. */
  private async rename({ id }: WhatsAppNumber, names: PhoneName[]): Promise<string[]> {
    const rows = names.map((n) => Prisma.sql`(${n.waId}, ${n.name}::text, ${n.changedAt}::timestamp)`);
    const chats = await this.prisma.$queryRaw<{ id: string; isNew: boolean }[]>`
      UPDATE "Conversation" v SET "phoneBookName" = n."name", "phoneBookNameAt" = n."changedAt"
      FROM "Conversation" old, "Contact" c, (VALUES ${Prisma.join(rows)}) AS n("waId", "name", "changedAt")
      WHERE v."whatsappNumberId" = ${id}
        AND old."id" = v."id" AND c."id" = v."contactId" AND c."waId" = n."waId"
        AND (v."phoneBookNameAt" IS NULL OR v."phoneBookNameAt" <= n."changedAt")
      RETURNING v."id", old."phoneBookName" IS DISTINCT FROM n."name" AS "isNew"`;
    return chats.filter((c) => c.isNew).map((c) => c.id);
  }
}
