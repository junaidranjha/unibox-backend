import type { Message, Prisma, Reminder } from '@prisma/client';

/** Somebody asked to come back to a chat they have. */
export const REMINDER = { include: { user: { select: { name: true } } } } satisfies Prisma.ConversationAssignment$reminderArgs;

export const EVENT_KINDS = ['REMINDER_DUE', 'REMINDER_EARLY', 'REMINDER_REMOVED'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Chats whose reminder is still to come, by its time, so none stays away when our sweep does not run. */
export const underReminders = (now: Date): Prisma.ConversationWhereInput => ({ assignment: { reminder: { returnedAt: null, at: { gt: now } } } });

/**
 * Leaves out chats that stand only under "Reminders". The one rule for lists and counts. Never one whose
 * customer waits for an answer, nor one whose last message was not sent, nor one with a note that names this
 * person and that they have not seen.
 */
export const notPutAside = (userId: string, now = new Date()): Prisma.ConversationWhereInput => ({
  NOT: {
    ...underReminders(now),
    waitingSince: null,
    NOT: { lastMessage: { direction: 'OUTBOUND', status: 'FAILED' } },
    notes: { none: { mentions: { some: { userId, seenAt: null } } } },
  },
});

/** The customer wrote, so nobody has to wait for the reminder. Call it where the message counts as unread. */
export async function endReminderEarly(tx: Prisma.TransactionClient, message: Pick<Message, 'conversationId' | 'createdAt'>): Promise<void> {
  const { conversationId, createdAt } = message;
  // In one statement: its time can come at this very moment.
  const [reminder] = await tx.$queryRaw<Reminder[]>`DELETE FROM "Reminder" WHERE "conversationId" = ${conversationId} RETURNING *`;
  if (!reminder || reminder.returnedAt) return; // none, or the chat was back already
  await sayEarly(tx, reminder, conversationId, createdAt);
}

const sayEarly = (tx: Prisma.TransactionClient, reminder: Reminder, conversationId: string, wroteAt: Date): Promise<unknown> =>
  tx.conversationEvent.create({
    data: {
      organizationId: reminder.organizationId,
      conversationId,
      kind: 'REMINDER_EARLY' satisfies EventKind,
      userId: reminder.userId,
      askedAt: reminder.setAt,
      createdAt: new Date(wroteAt.getTime() - 1), // stands above the message
    },
  });

/** Emails about the reminders of a chat, by the start of `AlertEmail.event`. */
export const reminderEmails = (conversationId: string): string => `reminder:${conversationId}:`;

/**
 * Two chats become one (see joined-chats.ts). Call it before their assignments change: a reminder is deleted with
 * its assignment. The chosen one is stored by keepReminder.
 */
export const takeReminders = (tx: Prisma.TransactionClient, conversationIds: string[]): Promise<Reminder[]> =>
  tx.$queryRaw<Reminder[]>`DELETE FROM "Reminder" WHERE "conversationId" = ANY(${conversationIds}) RETURNING *`;

/**
 * Of whoever has the chat afterwards, and only one: one that has come back already, or else the one that comes
 * first. It keeps all its times, so nobody is told twice. `wroteAt` is when the customer last wrote in either chat.
 */
export async function keepReminder(
  tx: Prisma.TransactionClient,
  reminders: Reminder[],
  { kept, gone, holder, wroteAt }: { kept: string; gone: string; holder: string | null; wroteAt: Date | null },
): Promise<void> {
  const [reminder] = reminders
    .filter((r) => r.userId === holder)
    .sort((a, b) => Number(!a.returnedAt) - Number(!b.returnedAt) || a.at.getTime() - b.at.getTime());
  if (reminder) {
    if (!reminder.returnedAt && wroteAt && wroteAt > reminder.setAt) await sayEarly(tx, reminder, kept, wroteAt);
    else await tx.reminder.create({ data: { ...reminder, conversationId: kept } });
  }
  await tx.conversationEvent.updateMany({ where: { conversationId: gone }, data: { conversationId: kept } });
  // Else the same reminder could be emailed a second time.
  const [from, to] = [reminderEmails(gone), reminderEmails(kept)];
  await tx.$executeRaw`
    UPDATE "AlertEmail" g SET "event" = ${to} || substr(g."event", ${from.length + 1}::int)
    WHERE starts_with(g."event", ${from}) AND NOT EXISTS (
      SELECT FROM "AlertEmail" k WHERE k."userId" = g."userId" AND k."event" = ${to} || substr(g."event", ${from.length + 1}::int))`;
}

/** Whoever has the chat now did not ask for it. */
export async function dropRemindersOfOthers(db: Prisma.TransactionClient, conversationId: string, holderId: string): Promise<void> {
  await db.reminder.deleteMany({ where: { conversationId, userId: { not: holderId } } });
}
