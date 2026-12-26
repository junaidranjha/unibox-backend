import { Prisma, type PrismaClient } from '@prisma/client';

/**
 * Names from the contact list of a customer's phone. We keep only those of people who have a chat here,
 * in Conversation.phoneBookName. WhatsApp sends the whole list, often before the chats, so the others
 * wait in HeldPhoneName for a short time. PhoneImport.holdUntil says whether it still takes names.
 */

const HOUR = 60 * 60_000;
/** Counted from the moment the number was connected. */
export const HOLD_MS = 48 * HOUR;
const HOLD_AFTER_IMPORT_MS = HOUR;

type Db = Pick<Prisma.TransactionClient, '$executeRaw'>;

/** Give chats of a number the names waiting for them: some chats, or all of them. */
export async function copyHeldNames(db: Db, whatsappNumberId: string, conversationIds?: string[]): Promise<void> {
  if (conversationIds?.length === 0) return;
  const some = conversationIds ? Prisma.sql`AND v."id" IN (${Prisma.join(conversationIds)})` : Prisma.empty;
  await db.$executeRaw`
    UPDATE "Conversation" v SET "phoneBookName" = h."name", "phoneBookNameAt" = h."changedAt"
    FROM "Contact" c, "HeldPhoneName" h
    WHERE v."whatsappNumberId" = ${whatsappNumberId} ${some}
      AND c."id" = v."contactId"
      AND h."whatsappNumberId" = v."whatsappNumberId" AND h."waId" = c."waId"
      AND h."expiresAt" > ${new Date()}
      AND (v."phoneBookNameAt" IS NULL OR v."phoneBookNameAt" < h."changedAt")`;
}

/** Delete the names of everybody without a chat, and take no more. */
export async function emptyHold(prisma: PrismaClient, whatsappNumberId: string): Promise<void> {
  await prisma.$transaction((tx) => emptyHoldIn(tx, whatsappNumberId));
}

export async function emptyHoldIn(tx: Prisma.TransactionClient, whatsappNumberId: string): Promise<void> {
  // First: it waits for names being added right now, and the next ones find it closed.
  await tx.phoneImport.updateMany({ where: { whatsappNumberId }, data: { holdUntil: null } });
  await copyHeldNames(tx, whatsappNumberId);
  await tx.heldPhoneName.deleteMany({ where: { whatsappNumberId } });
}

/** The older chats are all here. Keep the names a little longer, for pieces that come late. */
export async function shortenHold(prisma: PrismaClient, whatsappNumberId: string): Promise<void> {
  const until = new Date(Date.now() + HOLD_AFTER_IMPORT_MS);
  await prisma.$transaction([
    prisma.phoneImport.updateMany({
      where: { whatsappNumberId, holdUntil: { gt: until } },
      data: { holdUntil: until },
    }),
    prisma.heldPhoneName.updateMany({
      where: { whatsappNumberId, expiresAt: { gt: until } },
      data: { expiresAt: until },
    }),
  ]);
}
