import type { Prisma, Role } from '@prisma/client';
import { canViewConversation } from './conversation-visibility';

/** Marked as unread by a person. Kept apart from `unreadCount`, which counts messages of the customer. */
export const UNREAD_MARK = {
  select: {
    userId: true,
    user: {
      select: {
        name: true,
        memberships: { select: { organizationId: true, role: true } },
        numberAssignments: { select: { whatsappNumberId: true } },
      },
    },
  },
} satisfies Prisma.Conversation$unreadMarkArgs;

type UnreadMark = Prisma.UnreadMarkGetPayload<typeof UNREAD_MARK>;

/** Chats that look unread in the list. */
export const LOOKS_UNREAD = {
  OR: [{ unreadCount: { gt: 0 } }, { unreadMark: { isNot: null } }],
} satisfies Prisma.ConversationWhereInput;

/**
 * Whose mark it is. Null when they left the team, or can no longer see the chat: they cannot come back to
 * clear it, so then anybody clears it by opening the chat.
 */
export function markOwner(conv: {
  organizationId: string;
  whatsappNumberId: string;
  assignment: { userId: string } | null;
  unreadMark: UnreadMark | null;
}): { userId: string; name: string } | null {
  const { userId, user } = conv.unreadMark ?? {};
  const role: Role | undefined = user?.memberships.find((m) => m.organizationId === conv.organizationId)?.role;
  if (!userId || !user || !role) return null;
  const isVisible = canViewConversation(
    { userId, role },
    {
      assigneeId: conv.assignment?.userId ?? null,
      isNumberStaff: user.numberAssignments.some((n) => n.whatsappNumberId === conv.whatsappNumberId),
    },
  );
  return isVisible ? { userId, name: user.name } : null;
}

/** An answer that WhatsApp took clears everybody's mark, unless somebody marked the chat after it was written. */
export async function clearMark(tx: Prisma.TransactionClient, conversationId: string, answeredAt: Date): Promise<void> {
  await tx.unreadMark.deleteMany({
    where: { conversationId, createdAt: { lte: answeredAt } },
  });
}
