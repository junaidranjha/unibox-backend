import { Prisma, Role } from '@prisma/client';

/**
 * Who may see a conversation. The only definition of the rule: REST lists, REST single reads and
 * socket recipients all use this file, so change both forms together.
 * - OWNER/ADMIN: any conversation in the org.
 * - AGENT: conversations assigned to them, OR unassigned conversations whose WhatsApp number they
 *   are assigned to.
 */
export function canViewConversation(
  viewer: { userId: string; role: Role },
  conv: { assigneeId: string | null; isNumberStaff: boolean },
): boolean {
  if (viewer.role === Role.OWNER || viewer.role === Role.ADMIN) return true;
  if (conv.assigneeId) return conv.assigneeId === viewer.userId;
  return conv.isNumberStaff;
}

/** The same rule as a query filter. */
export function visibleConversationsWhere(viewer: {
  userId: string;
  role: Role;
  organizationId: string;
}): Prisma.ConversationWhereInput {
  const { userId, role, organizationId } = viewer;
  if (role === Role.OWNER || role === Role.ADMIN) return { organizationId };
  return {
    organizationId,
    OR: [
      { assignment: { userId } },
      { assignment: null, whatsappNumber: { assignments: { some: { organizationId, userId } } } },
    ],
  };
}

/**
 * Which numbers a user may list. An agent gets the numbers they staff, plus any number that has a
 * conversation assigned to them, so every conversation they can open still shows its number.
 */
export function visibleNumbersWhere(viewer: {
  userId: string;
  role: Role;
  organizationId: string;
}): Prisma.WhatsAppNumberWhereInput {
  const { userId, role, organizationId } = viewer;
  if (role === Role.OWNER || role === Role.ADMIN) return { organizationId };
  return {
    organizationId,
    OR: [
      { assignments: { some: { organizationId, userId } } },
      { conversations: { some: { organizationId, assignment: { userId } } } },
    ],
  };
}

/** The same rule for one number and one member. */
export function canViewNumber(
  viewer: { role: Role },
  number: { isStaff: boolean; hasAssignedConversation: boolean },
): boolean {
  if (viewer.role === Role.OWNER || viewer.role === Role.ADMIN) return true;
  return number.isStaff || number.hasAssignedConversation;
}
