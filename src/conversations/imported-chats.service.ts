import { Injectable, Logger } from '@nestjs/common';
import { MessageDirection, MessageStatus, MessageType, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService, lastMessageData } from './conversations.service';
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
  waId: string;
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
   * Safe to repeat, and pieces may come in any order. Nothing here counts as unread, and customers who
   * wrote before `settledAt` do not count as waiting, because those chats were handled on the phone. The
   * exception is someone whose message arrived live and has no answer yet.
   */
  async store(
    number: { organizationId: string; id: string },
    chats: ImportedChat[],
    settledAt: Date,
  ): Promise<{ changed: string[]; unreadable: number }> {
    const result = { changed: [] as string[], unreadable: 0 };
    for (let i = 0; i < chats.length; i += CHATS_AT_ONCE) {
      const done = await this.storeSome(number, chats.slice(i, i + CHATS_AT_ONCE), settledAt);
      result.changed.push(...done.changed);
      result.unreadable += done.unreadable;
    }
    return result;
  }

  private async storeSome(
    { organizationId, id: whatsappNumberId }: { organizationId: string; id: string },
    chats: ImportedChat[],
    settledAt: Date,
  ) {
    const conversationOf = await this.openChats(organizationId, whatsappNumberId, chats.map((c) => c.waId));
    const ids = [...new Set(conversationOf.values())].sort();
    // Before the messages: should this stop halfway, no old message can appear as waiting.
    await this.settle(ids, settledAt);

    const importedAt = new Date();
    const rows = chats.flatMap(({ waId, messages }) =>
      messages.map(({ timestamp, ...m }) => ({
        ...m,
        organizationId,
        conversationId: conversationOf.get(waId)!,
        createdAt: timestamp,
        importedAt,
      })),
    );
    const { added, unreadable } = await this.insert(rows);
    // The rest looks at what is stored, not at `added`, so a repeat finishes what an earlier try did not.
    for (let i = 0; i < rows.length; i += MESSAGES_AT_ONCE) {
      const some = rows.slice(i, i + MESSAGES_AT_ONCE).map((r) => r.waMessageId);
      await this.conversations.applyDeletions(whatsappNumberId, some);
      await this.conversations.applyEarlyReactions({ whatsappNumberId, waMessageId: { in: some } });
    }
    await this.showNewest(ids);
    // Again: the older messages can show that somebody answered a waiting customer on the phone.
    await this.settle(ids, settledAt);
    await this.refreshWaiting(ids);
    return { changed: [...new Set(added.map((m) => m.conversationId))], unreadable };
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

  /**
   * Count everything before `settledAt` as dealt with on the phone, but never a live message that nobody
   * has answered yet.
   */
  private async settle(ids: string[], settledAt: Date): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "Conversation" v SET "handledUntil" = n."until"
      FROM (
        SELECT c."id", LEAST(${settledAt}::timestamp, (
          SELECT MIN(m."createdAt") - interval '1 millisecond' FROM "Message" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'INBOUND' AND m."importedAt" IS NULL
            AND m."createdAt" > COALESCE(c."handledUntil", '-infinity')
            AND m."createdAt" > COALESCE((
              SELECT MAX(r."createdAt") FROM "Message" r
              WHERE r."conversationId" = c."id" AND r."direction" = 'OUTBOUND' AND r."type" <> 'SYSTEM'
                AND r."status" IN ('SENT', 'DELIVERED', 'READ')), '-infinity')
        )) AS "until"
        FROM "Conversation" c WHERE c."id" IN (${Prisma.join(ids)})
      ) n
      WHERE v."id" = n."id" AND (v."handledUntil" IS NULL OR v."handledUntil" < n."until")`;
  }

  private async insert(rows: Prisma.MessageCreateManyInput[]) {
    const added: { conversationId: string }[] = [];
    let unreadable = 0;
    const select = { conversationId: true };
    for (let i = 0; i < rows.length; i += MESSAGES_AT_ONCE) {
      const data = rows.slice(i, i + MESSAGES_AT_ONCE);
      try {
        added.push(...(await this.prisma.message.createManyAndReturn({ data, skipDuplicates: true, select })));
      } catch (err) {
        if (!isAboutTheData(err)) throw err;
        // One message the database cannot store must not cost all the others.
        for (const row of data) {
          try {
            added.push(...(await this.prisma.message.createManyAndReturn({ data: [row], skipDuplicates: true, select })));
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

  /** Show each chat's newest message in the list, unless a newer one is already there. */
  private async showNewest(ids: string[]): Promise<void> {
    const newest = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT m."id" FROM "Conversation" v
      CROSS JOIN LATERAL (
        SELECT "id", "createdAt" FROM "Message"
        WHERE "conversationId" = v."id" ORDER BY "createdAt" DESC, "id" DESC LIMIT 1
      ) m
      WHERE v."id" IN (${Prisma.join(ids)}) AND (v."lastMessageAt" IS NULL OR v."lastMessageAt" < m."createdAt")`;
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
      WHERE v."id" = n."conversationId" AND (v."lastMessageAt" IS NULL OR v."lastMessageAt" < n."at")`;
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
