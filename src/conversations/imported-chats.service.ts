import { Injectable, Logger } from '@nestjs/common';
import { MessageDirection, MessageStatus, MessageType, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Missed } from 'src/whatsapp-numbers/number-outages';
import { ConversationsService, IMPORT_TX, lastMessageData, type AddedMessage } from './conversations.service';
import { isKnown, newerIdOf, reveal } from './customer-identity';
import { whileNobodyMoves } from './again';
import { hiddenKey, isHidden } from './hidden-number';
import { sameAccount } from './joined-chats';
import { copyHeldNames } from './held-names';

/** A message as the phone had it. */
export interface HistoricalMessage {
  waMessageId: string;
  direction: MessageDirection;
  type: MessageType;
  text?: string;
  fileName?: string;
  status: MessageStatus;
  errorMessage?: string;
  timestamp: Date;
  metadata?: Prisma.InputJsonValue;
}

export interface ImportedChat<T extends HistoricalMessage = HistoricalMessage> {
  /** Empty when WhatsApp left out the phone number. Then there is a userId. */
  waId: string;
  userId?: string;
  username?: string | null;
  /** Oldest first. */
  messages: T[];
}

/** One statement can hold only so many values. */
const MESSAGES_AT_ONCE = 500;
const CHATS_AT_ONCE = 500;

/**
 * Stores older chats copied from the phone of a number used next to the WhatsApp Business app. One event
 * can hold thousands of short chats, so everything is written for many chats at once.
 */
@Injectable()
export class ImportedChatsService {
  private readonly logger = new Logger(ImportedChatsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
  ) {}

  /**
   * Safe to repeat, and pieces may come in any order. Older chats do not count as unread, and customers who
   * wrote before `missed.settledAt` do not count as waiting, because those chats were handled on the phone.
   * The exception is someone whose message arrived live and has no answer yet. What customers wrote after that,
   * while the number did not work, is as new as a live message.
   */
  async store(
    number: { organizationId: string; id: string },
    chats: ImportedChat[],
    missed: Missed,
  ): Promise<{ changed: string[]; unreadable: number }> {
    const result = { changed: [] as string[], unreadable: 0 };
    for (let i = 0; i < chats.length; i += CHATS_AT_ONCE) {
      const done = await this.storeSome(number, chats.slice(i, i + CHATS_AT_ONCE), missed);
      result.changed.push(...done.changed);
      result.unreadable += done.unreadable;
    }
    return result;
  }

  private async storeSome(
    { organizationId, id: whatsappNumberId }: { organizationId: string; id: string },
    chats: ImportedChat[],
    missed: Missed,
  ) {
    const { settledAt } = missed;
    const { keys, conversationOf } = await whileNobodyMoves(this.prisma, organizationId, chats.flatMap((c) => c.userId || []), async () => {
      chats = await this.asNow({ organizationId, whatsappNumberId }, chats);
      const keys = await this.keysOf(organizationId, whatsappNumberId, chats);
      const conversationOf = await this.openChats(organizationId, whatsappNumberId, keys);
      await this.noteIds(chats.map((c, i) => ({ ...c, conversationId: conversationOf.get(keys[i]!)! })));
      return { keys, conversationOf };
    });
    const ids = [...new Set(conversationOf.values())].sort();
    // Before the messages: should this stop halfway, no old message can appear as waiting.
    await this.conversations.settle(ids, settledAt);

    const importedAt = new Date();
    const rows = chats.flatMap(({ messages }, i) =>
      messages.map(({ timestamp, ...m }) => ({
        ...m,
        organizationId,
        conversationId: conversationOf.get(keys[i]!)!,
        createdAt: timestamp,
        importedAt,
      })),
    );
    const { added, unreadable } = await this.insert(rows, missed);
    // The rest looks at what is stored, not at `added`, so a repeat finishes what an earlier try did not.
    for (let i = 0; i < rows.length; i += MESSAGES_AT_ONCE) {
      const some = rows.slice(i, i + MESSAGES_AT_ONCE).map((r) => r.waMessageId);
      await this.conversations.applyDeletions(whatsappNumberId, some);
      await this.conversations.applyEarlyReactions({ whatsappNumberId, waMessageId: { in: some } });
    }
    await this.showNewest(ids);
    // Again: the older messages can show that somebody answered a waiting customer on the phone.
    await this.conversations.settle(ids, settledAt);
    await this.refreshWaiting(ids);
    return { changed: [...new Set(added.map((m) => m.conversationId))], unreadable };
  }

  /** Copies can be from before a customer changed their number. */
  private async asNow(at: { organizationId: string; whatsappNumberId: string }, chats: ImportedChat[]): Promise<ImportedChat[]> {
    const changes = await this.prisma.customerIdChange.findMany({
      where: { organizationId: at.organizationId, whatsappNumber: await sameAccount(this.prisma, at.whatsappNumberId), previousUserId: { in: chats.flatMap((c) => c.userId ?? []) } },
      select: { previousUserId: true },
    });
    const newer = new Map<string, string | null>();
    for (const { previousUserId: old } of changes) {
      if (newer.has(old)) continue;
      const id = await newerIdOf(this.prisma, at, old);
      // As for a live message (see customerOf in webhooks.processor.ts).
      newer.set(old, id && (this.conversations.canJoin || (await isKnown(this.prisma, at.organizationId, id))) ? id : null);
    }
    return chats.map((c) => {
      const userId = c.userId && newer.get(c.userId);
      return userId ? { ...c, waId: '', userId } : c;
    });
  }

  /** What `Contact.waId` is for each customer: the phone number, or its stand-in (see customer-identity.ts). */
  private async keysOf(organizationId: string, whatsappNumberId: string, chats: ImportedChat[]): Promise<string[]> {
    const known = await this.prisma.conversation.findMany({
      where: { organizationId, customerUserId: { in: chats.flatMap((c) => c.userId ?? []) } },
      select: { whatsappNumberId: true, customerUserId: true, contact: true },
    });
    const keys: string[] = [];
    for (const { waId, userId } of chats) {
      const theirs = known.filter((c) => userId && c.customerUserId === userId);
      const contact = (theirs.find((c) => c.whatsappNumberId === whatsappNumberId) ?? theirs[0])?.contact;
      if (!waId) keys.push(contact?.waId ?? hiddenKey(userId!));
      else if (contact && isHidden(contact)) {
        // Joining two chats is left to the next live message, which shows it to the team at once.
        const customer = await reveal(this.prisma, { organizationId, whatsappNumberId, canJoin: false }, contact, waId, userId!);
        keys.push(customer.contact.waId);
      } else keys.push(waId);
    }
    return keys;
  }

  /** Copied chats are older than live ones, so they only fill in what is not known. */
  private async noteIds(chats: { conversationId: string; userId?: string; username?: string | null }[]): Promise<void> {
    const rows = chats.flatMap((c) =>
      c.userId ? [Prisma.sql`(${c.conversationId}, ${c.userId}, ${c.username ?? null}::text)`] : [],
    );
    if (rows.length === 0) return;
    await this.prisma.$transaction([
      this.prisma.$executeRaw`
        UPDATE "Conversation" v SET "customerUserId" = n."userId"
        FROM (VALUES ${Prisma.join(rows)}) AS n("id", "userId", "username")
        WHERE v."id" = n."id" AND v."customerUserId" IS NULL`,
      this.prisma.$executeRaw`
        UPDATE "Contact" c SET "username" = n."username"
        FROM "Conversation" v, (VALUES ${Prisma.join(rows)}) AS n("id", "userId", "username")
        WHERE v."id" = n."id" AND c."id" = v."contactId" AND c."username" IS NULL AND n."username" IS NOT NULL`,
    ]);
  }

  /** The chat of each customer, new or not. */
  private async openChats(
    organizationId: string,
    whatsappNumberId: string,
    waIds: string[],
  ): Promise<Map<string, string>> {
    const wanted = [...new Set(waIds)].sort(); // the same order everywhere, so two imports cannot block each other
    await this.prisma.contact.createMany({
      data: wanted.map((waId) => ({ organizationId, waId })),
      skipDuplicates: true,
    });
    const contacts = await this.prisma.contact.findMany({
      where: { organizationId, waId: { in: wanted } },
      select: { id: true, waId: true },
    });
    const created = await this.prisma.conversation.createManyAndReturn({
      data: contacts.map((c) => ({ organizationId, whatsappNumberId, contactId: c.id })),
      skipDuplicates: true,
      select: { id: true },
    });
    await copyHeldNames(this.prisma, whatsappNumberId, created.map((c) => c.id));
    const conversations = await this.prisma.conversation.findMany({
      where: { whatsappNumberId, contactId: { in: contacts.map((c) => c.id) } },
      select: { id: true, contactId: true },
    });
    const byContact = new Map(conversations.map((c) => [c.contactId, c.id]));
    return new Map(contacts.map((c) => [c.waId, byContact.get(c.id)!]));
  }

  /** Messages the number missed are counted as new together with storing them, or a repeat would not know them. */
  private async insert(rows: Prisma.MessageCreateManyInput[], missed: Missed) {
    const added: AddedMessage[] = [];
    let unreadable = 0;
    const select = { conversationId: true, direction: true, type: true, metadata: true, createdAt: true };
    const add = async (data: Prisma.MessageCreateManyInput[]): Promise<void> => {
      const stored = await this.prisma.$transaction(async (tx) => {
        const fresh = await tx.message.createManyAndReturn({ data, skipDuplicates: true, select });
        await this.conversations.markMissed(tx, fresh, missed);
        return fresh;
      }, IMPORT_TX);
      added.push(...stored);
    };
    for (let i = 0; i < rows.length; i += MESSAGES_AT_ONCE) {
      const data = rows.slice(i, i + MESSAGES_AT_ONCE);
      try {
        await add(data);
      } catch (err) {
        if (!isAboutTheData(err)) throw err;
        // One message the database cannot store must not cost all the others.
        for (const row of data) {
          try {
            await add([row]);
          } catch (one) {
            if (!isAboutTheData(one)) throw one;
            unreadable++;
          }
        }
      }
    }
    if (unreadable) this.logger.warn(`Left out ${unreadable} older messages that could not be stored`);
    return { added, unreadable };
  }

  /**
   * Show each chat's newest message in the list, unless a newer one is already there. What the phone sent by itself
   * only when there is nothing else.
   */
  private async showNewest(ids: string[]): Promise<void> {
    const newest = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT m."id" FROM "Conversation" v
      LEFT JOIN "Message" shown ON shown."id" = v."lastMessageId"
      CROSS JOIN LATERAL (
        (SELECT "id", "createdAt", 0 AS "rank" FROM "Message"
        WHERE "conversationId" = v."id" AND NOT "isAutomatic" ORDER BY "createdAt" DESC, "id" DESC LIMIT 1)
        UNION ALL
        (SELECT "id", "createdAt", 1 FROM "Message"
        WHERE "conversationId" = v."id" ORDER BY "createdAt" DESC, "id" DESC LIMIT 1)
        ORDER BY "rank" LIMIT 1
      ) m
      WHERE v."id" IN (${Prisma.join(ids)}) AND (v."lastMessageAt" IS NULL OR v."lastMessageAt" < m."createdAt" OR (shown."isAutomatic" AND m."rank" = 0))`;
    if (newest.length === 0) return;
    const messages = await this.prisma.message.findMany({ where: { id: { in: newest.map((m) => m.id) } } });
    const rows = messages.map((m) => {
      const { lastMessageId, lastMessageAt, lastMessagePreview } = lastMessageData(m);
      return Prisma.sql`(${m.conversationId}, ${lastMessageId}, ${lastMessageAt}::timestamp, ${lastMessagePreview})`;
    });
    await this.prisma.$executeRaw`
      UPDATE "Conversation" v
      SET "lastMessageId" = n."messageId", "lastMessageAt" = n."at", "lastMessagePreview" = n."preview", "updatedAt" = now()
      FROM (VALUES ${Prisma.join(rows)}) AS n("conversationId", "messageId", "at", "preview")
      WHERE v."id" = n."conversationId" AND (v."lastMessageAt" IS NULL OR v."lastMessageAt" < n."at"
        OR EXISTS (SELECT 1 FROM "Message" s WHERE s."id" = v."lastMessageId" AND s."isAutomatic"))`;
  }

  /** Only a few of these chats can be waiting at all, so find those first. */
  private async refreshWaiting(ids: string[]): Promise<void> {
    const candidates = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT v."id" FROM "Conversation" v
      WHERE v."id" IN (${Prisma.join(ids)})
        AND (v."waitingSince" IS NOT NULL OR EXISTS (
          SELECT 1 FROM "Message" m
          WHERE m."conversationId" = v."id" AND m."direction" = 'INBOUND' AND m."createdAt" > v."handledUntil"))`;
    for (const { id } of candidates) await this.conversations.refreshWaiting(id);
  }
}

/** The database works, but refuses this content. Anything else is worth another try. */
function isAboutTheData(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientValidationError) return true;
  if (err instanceof Prisma.PrismaClientUnknownRequestError) return true;
  return err instanceof Prisma.PrismaClientKnownRequestError && BAD_DATA.has(err.code);
}

/** Too long, out of range, wrong value, or a raw error of that kind. */
const BAD_DATA = new Set(['P2000', 'P2005', 'P2006', 'P2007', 'P2009', 'P2019', 'P2020', 'P2023', 'P2033']);
