import type { Role } from '@prisma/client';
import { canViewConversation } from 'src/conversations/conversation-visibility';

/** Alerts are about chats that somebody sees, and that are theirs or nobody's. */
export const isToldAbout = (
  person: { userId: string; role: Role },
  chat: { assigneeId: string | null; staff: string[] },
): boolean =>
  (!chat.assigneeId || chat.assigneeId === person.userId) &&
  canViewConversation(person, { assigneeId: chat.assigneeId, isNumberStaff: chat.staff.includes(person.userId) });
