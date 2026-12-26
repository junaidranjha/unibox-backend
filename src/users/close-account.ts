import type { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { cancelInvites } from 'src/auth/auth.service';

/** Until the transaction ends, this person can neither join a workspace nor be deleted elsewhere. */
export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
}

/** Take someone out of one workspace. They may belong to others, so only this one's rows go. */
export async function leaveWorkspace(
  tx: Prisma.TransactionClient,
  { organizationId, userId, email }: { organizationId: string; userId: string; email: string },
): Promise<void> {
  const scope = { organizationId, userId };
  await tx.membership.deleteMany({ where: scope });
  await tx.numberAssignment.deleteMany({ where: scope });
  await tx.conversationAssignment.deleteMany({ where: scope });
  await cancelInvites(tx, organizationId, { email });
  await cancelInvites(tx, organizationId, { invitedById: userId });
}

/**
 * Delete the account of someone who left their last workspace; does nothing for anybody else. If a
 * workspace still has messages or notes they wrote, those stay with it under their name, and only the
 * email, password and picture go.
 */
export async function closeAccount(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await lockUser(tx, userId);
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { _count: { select: { memberships: true, messagesSent: true, notes: true } } },
  });
  if (!user || user._count.memberships) return;

  await tx.invite.deleteMany({ where: { invitedById: userId } });
  if (!user._count.messagesSent && !user._count.notes) {
    await tx.user.delete({ where: { id: userId } });
    return;
  }
  await tx.emailLink.deleteMany({ where: { userId } });
  await tx.alertEmail.deleteMany({ where: { userId } });
  await tx.user.update({
    where: { id: userId },
    data: {
      email: `deleted-${userId}@deleted.invalid`, // forgetClosedAccounts looks for this
      passwordHash: await argon2.hash(randomBytes(32)),
      avatarUrl: null,
      refreshTokenHash: null,
      resetTokenHash: null,
      resetExpiresAt: null,
      emailConfirmedAt: null,
    },
  });
}

/**
 * Names of deleted people stay only for the team that still has their messages or notes. Call after
 * deleting chats: whoever wrote nothing else that is left goes completely.
 */
export async function forgetClosedAccounts(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM "User" u
    WHERE u."email" = 'deleted-' || u."id" || '@deleted.invalid'
      AND NOT EXISTS (SELECT 1 FROM "Membership" m WHERE m."userId" = u."id")
      AND NOT EXISTS (SELECT 1 FROM "Message" s WHERE s."sentByUserId" = u."id")
      AND NOT EXISTS (SELECT 1 FROM "ConversationNote" n WHERE n."authorId" = u."id")`;
}
