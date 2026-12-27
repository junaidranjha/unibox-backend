import { BadRequestException, ConflictException, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConversationStatus, type Prisma, type Reminder } from '@prisma/client';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { ConversationDto } from 'src/conversations/dto/conversation.dto';
import type { EventKind } from 'src/conversations/reminder';
import { PrismaService } from 'src/prisma/prisma.service';
import type { SetReminderDto } from './dto/reminder.dto';

const MINUTE = 60_000;
const LONGEST_MS = 366 * 24 * 60 * MINUTE;
const AT_ONCE = 200;
/** The page offers "Undo" for some seconds, longer while the pointer is on it. */
const UNDO_MS = 2 * MINUTE;
/** While we waited for the chat it became one with another chat of the same customer. */
const JOINED_NOW = 'This chat has just changed. Try again.';

/**
 * "Remind me": whoever has a chat puts it aside until a time. Which lists leave it out is decided in
 * conversations/reminder.ts. It comes back at that time, and at once when the customer writes. Every minute we
 * look for those whose time has come.
 */
@Injectable()
export class RemindersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RemindersService.name);
  private timer?: NodeJS.Timeout;
  private isSweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly alerts: LiveAlertsService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), MINUTE);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async set(user: AuthenticatedUser, chatId: string, { at, userId = user.userId }: SetReminderDto): Promise<ConversationDto> {
    const { id: conversationId } = await this.conversations.loadCurrent(user, chatId);
    if (at.getTime() <= Date.now()) throw new BadRequestException('That time is over. Choose a later one.');
    if (at.getTime() > Date.now() + LONGEST_MS) throw new BadRequestException('Choose a time within a year.');
    const { organizationId } = user;
    await this.prisma.$transaction(async (tx) => {
      // Resolving it, or a message of the customer, comes wholly before this or wholly after.
      const [chat] = await tx.$queryRaw<{ status: ConversationStatus }[]>`
        SELECT "status"::text AS "status" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
      if (!chat) throw new ConflictException(JOINED_NOW);
      if (chat.status === ConversationStatus.RESOLVED) throw new ConflictException('This chat is resolved. Reopen it first.');
      if (userId === user.userId) {
        // Inserts nothing when somebody has it.
        await tx.conversationAssignment.createMany({
          data: [{ organizationId, conversationId, userId, assignedById: userId }],
          skipDuplicates: true,
        });
      }
      // The same for giving it to somebody else.
      const [holder] = await tx.$queryRaw<{ userId: string }[]>`
        SELECT "userId" FROM "ConversationAssignment" WHERE "conversationId" = ${conversationId} FOR NO KEY UPDATE`;
      if (holder?.userId !== userId) throw new ConflictException('Somebody else has this chat now. Only they can set a reminder.');
      const reminder = { userId, at, setAt: new Date(), returnedAt: null, toldAt: null };
      await tx.reminder.upsert({ where: { conversationId }, create: { ...reminder, organizationId, conversationId }, update: reminder });
      if (userId !== user.userId) {
        // Undone, so nobody has to read that it was removed.
        await tx.conversationEvent.deleteMany({
          where: { conversationId, kind: 'REMINDER_REMOVED' satisfies EventKind, userId, byUserId: user.userId, createdAt: { gt: new Date(Date.now() - UNDO_MS) } },
        });
      }
    });
    return this.conversations.publish(conversationId);
  }

  /** Whoever counted on it reads in the chat that somebody else removed it. */
  async remove(user: AuthenticatedUser, chatId: string): Promise<ConversationDto> {
    const { id: conversationId } = await this.conversations.loadCurrent(user, chatId);
    await this.prisma.$transaction(async (tx) => {
      if (!(await holdChat(tx, conversationId))) throw new ConflictException(JOINED_NOW);
      const [reminder] = await tx.$queryRaw<Reminder[]>`DELETE FROM "Reminder" WHERE "conversationId" = ${conversationId} RETURNING *`;
      if (!reminder || reminder.returnedAt || reminder.userId === user.userId) return;
      const { organizationId, userId, setAt } = reminder;
      const kind: EventKind = 'REMINDER_REMOVED';
      await tx.conversationEvent.create({ data: { organizationId, conversationId, kind, userId, askedAt: setAt, byUserId: user.userId } });
    });
    return this.conversations.publish(conversationId);
  }

  async sweep(): Promise<void> {
    if (this.isSweeping) return;
    this.isSweeping = true;
    try {
      await this.dropStray();
      const due = await this.prisma.reminder.findMany({
        where: { returnedAt: null, at: { lte: new Date() } },
        orderBy: { at: 'asc' },
        take: AT_ONCE,
      });
      for (const reminder of due) await this.safely(() => this.bringBack(reminder));
      const untold = await this.prisma.reminder.findMany({
        where: { returnedAt: { not: null }, toldAt: null },
        orderBy: { at: 'asc' },
      });
      for (const reminder of untold) await this.safely(() => this.tell(reminder));
    } catch (err) {
      this.logger.error(`Reminders not looked up: ${(err as Error).message}`);
    } finally {
      this.isSweeping = false;
    }
  }

  /** Several servers may see the same one. Somebody may also have moved it since we looked. */
  private async bringBack({ conversationId, organizationId, userId, at, setAt }: Reminder): Promise<void> {
    const isOurs = await this.prisma.$transaction(async (tx) => {
      await holdChat(tx, conversationId);
      const { count } = await tx.reminder.updateMany({
        where: { conversationId, setAt, returnedAt: null },
        data: { returnedAt: new Date() },
      });
      if (count === 0) return false;
      const kind: EventKind = 'REMINDER_DUE';
      await tx.conversationEvent.create({ data: { organizationId, conversationId, kind, userId, askedAt: setAt, createdAt: at } });
      return true;
    });
    if (isOurs) await this.conversations.publish(conversationId);
  }

  /** Once, by whichever server is first. In their quiet hours not yet. */
  private tell({ conversationId, organizationId, userId, setAt }: Reminder): Promise<void> {
    return this.alerts.reminded(organizationId, conversationId, userId, async () => {
      const { count } = await this.prisma.reminder.updateMany({
        where: { conversationId, setAt, toldAt: null, returnedAt: { not: null } },
        data: { toldAt: new Date() },
      });
      return count > 0; // none when they opened the chat meanwhile
    });
  }

  /** Of people who left the team, or who no longer have the chat: a server of the version before does not know it. */
  private async dropStray(): Promise<void> {
    const gone = await this.prisma.$queryRaw<{ conversationId: string }[]>`
      DELETE FROM "Reminder" r USING "ConversationAssignment" a
      WHERE a."conversationId" = r."conversationId" AND (a."userId" <> r."userId" OR NOT EXISTS (
        SELECT 1 FROM "Membership" m WHERE m."organizationId" = r."organizationId" AND m."userId" = r."userId"))
      RETURNING r."conversationId"`;
    for (const { conversationId } of gone) await this.safely(() => this.conversations.publish(conversationId));
  }

  /** Trouble with one must not stop the others. */
  private async safely(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.error(`Reminder not handled: ${(err as Error).message}`);
    }
  }
}

/** The chat before its reminder, as everybody who changes one does, so that nobody waits for each other. A new event needs it too. */
const holdChat = async (tx: Prisma.TransactionClient, conversationId: string): Promise<boolean> =>
  (await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Conversation" WHERE "id" = ${conversationId} FOR KEY SHARE`).length > 0;
