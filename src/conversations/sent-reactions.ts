import type { Message, Prisma, PrismaClient, SentReaction } from '@prisma/client';
import { isDeleted } from './message-label';

/** The newest reaction given from here that WhatsApp did not refuse. */
export const NEWEST_REACTION = {
  where: { isRefused: false, waId: { not: null } },
  orderBy: { createdAt: 'desc' },
  take: 1,
  select: { emoji: true, at: true, userId: true, isFromPhone: true, user: { select: { name: true } } },
} satisfies Prisma.Message$sentReactionsArgs;

type Newest = Prisma.SentReactionGetPayload<typeof NEWEST_REACTION>;

/** Who gave the reaction that is shown for this number. Null when it was made on the phone, or there is none. */
export function reactionBy(
  m: Pick<Message, 'ownReaction' | 'ownReactionAt'> & { sentReactions?: Newest[] },
): { userId: string | null; name: string | null } | null {
  const [newest] = m.sentReactions ?? [];
  const isShown = !!m.ownReaction && newest?.emoji === m.ownReaction && newest.at.getTime() === m.ownReactionAt?.getTime();
  return isShown && !newest.isFromPhone ? { userId: newest.userId, name: newest.user?.name ?? null } : null;
}

/** So that two changes to the reaction of one message see each other. */
const lock = (tx: Prisma.TransactionClient, messageId: string): Promise<unknown> =>
  tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id" = ${messageId} FOR NO KEY UPDATE`;

/** Call before asking WhatsApp, so that a refusal that comes back quickly finds it. */
export function noteReaction(
  db: PrismaClient,
  message: Pick<Message, 'id' | 'organizationId'>,
  by: { userId: string | null; isFromPhone?: boolean; askedById: string },
  emoji: string | null,
): Promise<SentReaction> {
  // Whole seconds, because WhatsApp's own times are, and the two are compared.
  const at = new Date(Math.floor(Date.now() / 1000) * 1000);
  return db.sentReaction.create({ data: { organizationId: message.organizationId, messageId: message.id, ...by, emoji, at } });
}

/** WhatsApp took it: show it, unless a newer one is shown already. */
export function showReaction(db: PrismaClient, { id, messageId, emoji, at, createdAt }: SentReaction, waId: string): Promise<void> {
  return db.$transaction(async (tx) => {
    await lock(tx, messageId);
    const message = await tx.message.findUnique({ where: { id: messageId } });
    if (!message) return; // deleted meanwhile, and this one with it
    const newer = await tx.sentReaction.count({
      where: { messageId, isRefused: false, waId: { not: null }, createdAt: { gt: createdAt } },
    });
    const isShown = newer === 0 && !isDeleted(message.type, message.metadata) && !(message.ownReactionAt && message.ownReactionAt > at);
    await tx.sentReaction.update({
      where: { id },
      data: { waId, beforeEmoji: message.ownReaction, beforeAt: message.ownReactionAt },
    });
    if (isShown) await tx.message.update({ where: { id: messageId }, data: { ownReaction: emoji, ownReactionAt: at } });
  });
}

/**
 * WhatsApp refused a reaction, often only some time after it had taken it: show again what was there before.
 * Returns that reaction, or null when this is about no reaction of ours.
 */
export async function refuseReaction(
  db: PrismaClient,
  where: { id: string } | { waId: string; message: { conversation: { whatsappNumberId: string } } },
): Promise<SentReaction | null> {
  const found = await db.sentReaction.findFirst({ where: { ...where, isRefused: false } });
  if (!found) return null;
  const { id, messageId } = found;
  return db.$transaction(async (tx) => {
    await lock(tx, messageId);
    const { emoji, at, beforeEmoji, beforeAt } = await tx.sentReaction.update({ where: { id }, data: { isRefused: true } });
    const message = await tx.message.findUniqueOrThrow({ where: { id: messageId } });
    // A later one must not bring this one back, should it be refused too.
    await tx.sentReaction.updateMany({
      where: { messageId, id: { not: id }, beforeEmoji: emoji, beforeAt: at },
      data: { beforeEmoji, beforeAt },
    });
    const isShown = message.ownReaction === emoji && message.ownReactionAt?.getTime() === at.getTime();
    if (isShown) await tx.message.update({ where: { id: messageId }, data: { ownReaction: beforeEmoji, ownReactionAt: beforeAt } });
    return found;
  });
}

/**
 * The reaction that this person's newest one replaced or took away, and who had given it. Null when theirs is
 * not the newest any more, or there was none.
 */
export async function replacedBy(
  db: PrismaClient,
  { id: messageId, ownReactionAt }: Pick<Message, 'id' | 'ownReactionAt'>,
  userId: string,
): Promise<{ emoji: string; by: { userId: string | null; isFromPhone: boolean } } | null> {
  const taken = { messageId, isRefused: false, waId: { not: null } };
  const newest = await db.sentReaction.findFirst({ where: taken, orderBy: { createdAt: 'desc' } });
  if (!newest?.beforeEmoji || newest.userId !== userId || newest.at.getTime() !== ownReactionAt?.getTime()) return null;
  const { beforeEmoji: emoji, beforeAt: at } = newest;
  const before = at && (await db.sentReaction.findFirst({ where: { ...taken, id: { not: newest.id }, emoji, at }, orderBy: { createdAt: 'desc' } }));
  return { emoji, by: before ? { userId: before.userId, isFromPhone: before.isFromPhone } : { userId: null, isFromPhone: true } };
}

/** A reaction of this number is on its way, so an event about an unknown id may be about it. */
export async function isReacting(db: PrismaClient, whatsappNumberId: string): Promise<boolean> {
  const since = new Date(Date.now() - 60_000);
  const found = await db.sentReaction.findFirst({
    where: { waId: null, isRefused: false, createdAt: { gt: since }, message: { conversation: { whatsappNumberId } } },
    select: { id: true },
  });
  return !!found;
}
