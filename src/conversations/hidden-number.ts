import { createHash } from 'node:crypto';
import type { Contact, Conversation, Prisma } from '@prisma/client';
import type { ConversationContactDto } from './dto/conversation.dto';

/**
 * Stands in `Contact.waId` for a customer without a number. It has no digits, so that nothing can take it for a
 * phone number: not a search, not the page, and not a version of this app that does not know about it.
 */
const HIDDEN = 'hidden:';

export const isHidden = ({ waId }: Pick<Contact, 'waId'>): boolean => waId.startsWith(HIDDEN);

/** As a condition: the contact has a phone number. */
export const HAS_NUMBER = { waId: { not: { startsWith: HIDDEN } } } satisfies Prisma.ContactWhereInput;

/** Always the same for one user id, so that two messages arriving together meet in one contact. */
export const hiddenKey = (userId: string): string =>
  HIDDEN + createHash('sha256').update(userId).digest('hex').slice(0, 40).replace(/\d/g, (d) => 'ghijklmnop'[Number(d)]!);

/** The search for a customer by what the page calls them when they have no name: "Customer ID ··3403", or its end. */
export function tailIn(search: string): string | null {
  return /^(?:customer\s+id\s*)?[·.\s]*([a-z\d]{4})$/i.exec(search.trim())?.[1] ?? null;
}

export const NAMELESS = { waId: { startsWith: HIDDEN }, name: null, profileName: null, username: null } satisfies Prisma.ContactWhereInput;

/** Tells two customers apart who have neither a name nor a username. */
export const tailOf = (userId: string | null): string => (userId ?? '').slice(-4).toUpperCase();

/** The customer of a chat as people see them. The made-up value of somebody who hides their number never leaves the server. */
export function shownContact(
  conv: Pick<Conversation, 'phoneBookName' | 'customerUserId' | 'numberAskedAt'> & { contact: Pick<Contact, 'id' | 'waId' | 'name' | 'profileName' | 'username'> },
  waits: boolean,
): ConversationContactDto {
  const { contact, phoneBookName, customerUserId, numberAskedAt } = conv;
  const { id, waId, name, profileName, username } = contact;
  const isHidingIt = isHidden(contact);
  return {
    id,
    waId: isHidingIt ? '' : waId,
    name,
    phoneBookName,
    profileName,
    username,
    numberShared: !isHidingIt && !!numberAskedAt,
    hidden: isHidingIt ? { tail: tailOf(customerUserId), askedAt: numberAskedAt, waits } : null,
  };
}
