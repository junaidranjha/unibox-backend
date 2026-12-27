import { ConflictException } from '@nestjs/common';
import { MessageStatus, type Conversation, type Message, type Prisma } from '@prisma/client';

const DAY = 24 * 60 * 60_000;

/** The newest approved message of the last 24 hours that the customer has not answered. */
export function unanswered(db: Pick<Prisma.TransactionClient, 'message'>, conv: Pick<Conversation, 'id' | 'customerWroteAt'>): Promise<Message | null> {
  const since = Math.max(Date.now() - DAY, conv.customerWroteAt?.getTime() ?? 0);
  return db.message.findFirst({
    where: { conversationId: conv.id, approvedMessageId: { not: null }, status: { not: MessageStatus.FAILED }, createdAt: { gt: new Date(since) } },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * The same, for whoever is about to send one. Two people, or one with two windows, can send at the same moment. The
 * second one waits here until the first one is stored, and sees it. Every way in which an approved message goes out
 * comes through here, in the transaction that marks it as being sent.
 */
export async function lockedUnanswered(tx: Prisma.TransactionClient, conversationId: string): Promise<Message | null> {
  await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
  const conv = await tx.conversation.findUnique({ where: { id: conversationId }, select: { id: true, customerWroteAt: true } });
  return conv && unanswered(tx, conv);
}

/** `sentId` names the other one, so that whoever looks at it can say so with the next request. */
export const gotAnother = ({ id: sentId }: Message): ConflictException =>
  new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: 'APPROVED_CHANGED',
    message: 'Nothing was sent, because this customer has just got another approved message. Look at it first. Then send yours if it is still needed.',
    sentId,
  });
