import type { PrismaService } from 'src/prisma/prisma.service';
import { canViewConversation, canViewNumber } from './conversation-visibility';

export interface Viewer {
  userId: string;
  name: string;
}

/** Split an organization's current members into those who may see a conversation and the rest. */
export async function findConversationViewers(
  prisma: PrismaService,
  organizationId: string,
  conversationId: string,
): Promise<{ allowed: Viewer[]; others: Viewer[] }> {
  const [conv, members] = await Promise.all([
    prisma.conversation.findFirst({
      where: { id: conversationId, organizationId },
      select: {
        assignment: { select: { userId: true } },
        whatsappNumber: {
          select: { assignments: { where: { organizationId }, select: { userId: true } } },
        },
      },
    }),
    prisma.membership.findMany({
      where: { organizationId },
      select: { userId: true, role: true, user: { select: { name: true } } },
    }),
  ]);
  const allowed: Viewer[] = [];
  const others: Viewer[] = [];
  if (!conv) return { allowed, others };

  const staff = new Set(conv.whatsappNumber.assignments.map((a) => a.userId));
  for (const member of members) {
    const visible = canViewConversation(member, {
      assigneeId: conv.assignment?.userId ?? null,
      isNumberStaff: staff.has(member.userId),
    });
    (visible ? allowed : others).push({ userId: member.userId, name: member.user?.name ?? '' });
  }
  return { allowed, others };
}

/** Members who may see a number. */
export async function findNumberViewers(
  prisma: PrismaService,
  organizationId: string,
  whatsappNumberId: string,
): Promise<string[]> {
  const [members, staff, assignees] = await Promise.all([
    prisma.membership.findMany({
      where: { organizationId },
      select: { userId: true, role: true },
    }),
    prisma.numberAssignment.findMany({
      where: { organizationId, whatsappNumberId },
      select: { userId: true },
    }),
    prisma.conversationAssignment.findMany({
      where: { organizationId, conversation: { whatsappNumberId } },
      select: { userId: true },
      distinct: ['userId'],
    }),
  ]);
  const onNumber = new Set(staff.map((s) => s.userId));
  const withChat = new Set(assignees.map((a) => a.userId));
  return members
    .filter((m) =>
      canViewNumber(m, {
        isStaff: onNumber.has(m.userId),
        hasAssignedConversation: withChat.has(m.userId),
      }),
    )
    .map((m) => m.userId);
}
