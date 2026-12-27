import { Prisma, type Contact, type Conversation, type CustomerIdChange, type PrismaClient } from '@prisma/client';
import type { Address } from 'src/whatsapp/whatsapp.types';
import { WhatsAppSendError } from 'src/whatsapp/send-error';
import { again, identityLock, inLongTx } from './again';
import { forgetIfUnused, takeAlong } from './contact-permission';
import { hiddenKey, isHidden } from './hidden-number';
import { BEFORE_THEM, CHANGES, isSomebodyElses, JOIN_LATER, joinPair, noteSecondChats, sameAccount, SECOND_CHAT, TWO_PEOPLE, type ChatEventKind, type Meeting } from './joined-chats';
import { sameNumber } from './same-number';

/**
 * Who a customer is. WhatsApp names people by phone number, by a user id, or by both. It leaves the number out
 * for some who have a username, so we keep the pair whenever we see it:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 *
 * The id is kept per chat, because it is only good for the numbers of one Meta business. It changes when the
 * person changes their phone number.
 */
export interface CustomerIds {
  /** Digits only. */
  waId?: string;
  userId?: string;
}

/** Where a message to this customer goes. */
export function addressOf(conv: Pick<Conversation, 'customerUserId'> & { contact: Pick<Contact, 'waId'> }): Address {
  if (!isHidden(conv.contact)) return conv.contact.waId;
  if (conv.customerUserId) return { userId: conv.customerUserId };
  throw new WhatsAppSendError(
    'no phone number and no user id for this customer',
    'This customer has a new phone number and hides it. You can answer when they write again.',
    false,
  );
}

/** A chat with this person on any number of the workspace, this number first. */
async function chatOf(db: PrismaClient, where: { organizationId: string; whatsappNumberId: string }, customerUserId: string) {
  const { organizationId, whatsappNumberId } = where;
  const include = { contact: true } as const;
  return (
    (await db.conversation.findFirst({ where: { organizationId, whatsappNumberId, customerUserId }, include })) ??
    (await db.conversation.findFirst({ where: { organizationId, customerUserId }, include, orderBy: { createdAt: 'asc' } }))
  );
}

export const isKnown = async (db: PrismaClient, organizationId: string, customerUserId: string): Promise<boolean> =>
  !!(await db.conversation.findFirst({ where: { organizationId, customerUserId }, select: { id: true } }));

/**
 * The id this person has now, when Meta told us that this one is over, else null. Notices can come late and in any
 * order. Should they lead in a circle, the latest one counts, wherever one begins.
 */
async function newestIdOf(db: Prisma.TransactionClient, at: { organizationId: string; whatsappNumberId: string }, userId: string): Promise<string | null> {
  const where = { organizationId: at.organizationId, whatsappNumber: await sameAccount(db, at.whatsappNumberId) };
  const orderBy: Prisma.CustomerIdChangeOrderByWithRelationInput[] = [{ at: 'desc' }, { createdAt: 'desc' }, { userId: 'desc' }];
  const way: CustomerIdChange[] = [];
  for (let id = userId; ; ) {
    const change = await db.customerIdChange.findFirst({ where: { ...where, previousUserId: id }, orderBy });
    if (!change) return id === userId ? null : id;
    way.push(change);
    id = change.userId;
    const start = way.findIndex((c) => c.previousUserId === id);
    if (start < 0) continue;
    const last = way.slice(start).reduce((x, y) => (y.at > x.at || (+y.at === +x.at && y.createdAt > x.createdAt) ? y : x));
    return last.userId === userId ? null : last.userId;
  }
}

/**
 * Who a late event is about: the id this person has now, or null when the one it says is still good. It is good as
 * long as a chat of this number has it, because the notice for this number is still to come then.
 */
export async function newerIdOf(db: Prisma.TransactionClient, at: { organizationId: string; whatsappNumberId: string }, userId: string): Promise<string | null> {
  const { organizationId, whatsappNumberId } = at;
  const isGood = await db.conversation.findFirst({ where: { organizationId, whatsappNumberId, customerUserId: userId }, select: { id: true } });
  return isGood ? null : newestIdOf(db, at, userId);
}

interface Place {
  organizationId: string;
  whatsappNumberId: string;
  /** Two chats of one person may become one (see joined-chats.ts). */
  canJoin: boolean;
}

/** Whose chat it is from here on, and what happened when they turned out to have two. */
export interface Customer {
  contact: Contact;
  meeting?: Meeting | null;
}

/**
 * This chat belongs to the customer whom WhatsApp calls `waId`: another way to write the number that we wrote to. When
 * they have a chat on this number under that already, both stay.
 */
export async function putUnder(tx: Prisma.TransactionClient, chat: Conversation & { contact: Contact }, waId: string): Promise<void> {
  const { id, organizationId, whatsappNumberId, contact } = chat;
  if (contact.waId === waId) return;
  const real = await tx.contact.findUnique({ where: { organizationId_waId: { organizationId, waId } } });
  if (!real) return void (await tx.contact.update({ where: { id: contact.id }, data: { waId } }));
  if (await tx.conversation.count({ where: { whatsappNumberId, contactId: real.id } })) return;
  await tx.conversation.update({ where: { id }, data: { contactId: real.id } });
  await takeAlong(tx, contact.id, real.id);
}

/**
 * Whoever was written to first is stored with the number as somebody typed it, until WhatsApp says how it writes it.
 * That can be with the customer's answer. For numbers that are written in one way only, this asks nothing.
 */
async function putUnderOwnWay(db: PrismaClient, { organizationId, whatsappNumberId }: Pick<Place, 'organizationId' | 'whatsappNumberId'>, waId: string): Promise<void> {
  const [, other] = sameNumber(waId);
  if (!other) return;
  const where = { organizationId, whatsappNumberId, contact: { waId: other } };
  if (!(await db.conversation.findFirst({ where, select: { id: true } }))) return;
  await again(() => db.$transaction(async (tx) => {
    const chat = await tx.conversation.findFirst({ where, include: { contact: true } });
    if (chat) await putUnder(tx, chat, waId);
  }));
}

/** The contact these ids belong to, new or not. */
export async function findCustomer(
  db: PrismaClient,
  at: Place,
  { waId, userId }: CustomerIds,
  more: Pick<Prisma.ContactUncheckedCreateInput, 'profileName' | 'username'>,
): Promise<Customer> {
  if (waId) await putUnderOwnWay(db, at, waId);
  const known = userId ? (await chatOf(db, at, userId))?.contact : undefined;
  if (known && (!waId || isHidden(known))) {
    const { contact, meeting } = waId ? await reveal(db, at, known, waId, userId!) : { contact: known, meeting: null };
    return { contact: await db.contact.update({ where: { id: contact.id }, data: more }), meeting };
  }

  const { organizationId } = at;
  const key = waId || hiddenKey(userId!);
  const found = await db.contact.upsert({
    where: { organizationId_waId: { organizationId, waId: key } },
    create: { organizationId, waId: key, ...more },
    update: more,
  });
  // An id belongs to one person. The number says who that is.
  if (known && known.id !== found.id) {
    await db.conversation.updateMany({ where: { organizationId, contactId: known.id, customerUserId: userId }, data: { customerUserId: null } });
  }
  return { contact: found };
}

/**
 * WhatsApp told us the number of a customer who had none here. Call it only when it named number and id in one
 * event, or when the customer answered our own request for it.
 */
export async function reveal(db: PrismaClient, at: Place, hidden: Contact, waId: string, userId: string): Promise<Customer> {
  const { organizationId, whatsappNumberId, canJoin } = at;
  await putUnderOwnWay(db, at, waId);
  const { pair, ...found } = await inLongTx(db, async (tx): Promise<Customer & { pair?: [string, string]; other?: Contact }> => {
    await lockContact(tx, hidden.id);
    const contact = await tx.contact.findUnique({ where: { id: hidden.id } });
    const other = await tx.contact.findUnique({ where: { organizationId_waId: { organizationId, waId } } });
    if (!contact) return { contact: other ?? hidden };
    if (!isHidden(contact) || other?.id === contact.id) return { contact };
    if (!other) return { contact: await tx.contact.update({ where: { id: contact.id }, data: { waId } }) };

    // We knew this number already, from another chat.
    if (await isSomebodyElses(tx, { organizationId, contactId: other.id, whatsappNumberId }, userId)) {
      return { contact, meeting: { result: 'contradiction' } };
    }
    const chats = await tx.conversation.findMany({ where: { whatsappNumberId, contactId: { in: [contact.id, other.id] } } });
    const mine = chats.find((c) => c.contactId === contact.id);
    if (!mine) return { contact: other };
    if (chats.length === 2) return { contact, other, pair: [chats[0]!.id, chats[1]!.id] };
    await tx.conversation.update({ where: { id: mine.id }, data: { contactId: other.id } });
    await takeAlong(tx, contact.id, other.id);
    return { contact: other };
  });
  if (!pair || !canJoin) return { contact: found.contact, meeting: found.meeting ?? null };
  const meeting = await joinPair(db, organizationId, pair);
  // As long as there are two, new messages go on arriving where the last conversation was.
  return { contact: meeting?.result === 'joined' ? found.other! : found.contact, meeting };
}

const lockContact = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw`SELECT "id" FROM "Contact" WHERE "id" = ${id} FOR UPDATE`;

/** What Meta's notice about a new phone number says. */
export interface NewNumber {
  previousUserId?: string;
  userId: string;
  /** The number until now, when Meta says it. */
  from?: string;
  /** The new number, when Meta may share it. */
  waId?: string;
  at: Date;
}

/**
 * Meta's own notice that a customer has another phone number, and with it another user id. The number we have is
 * no longer theirs and can belong to somebody else soon, so nothing may be sent to it any more.
 *
 * It also says that the new number was not theirs until now. So a chat that is already under that number is never
 * joined with one of theirs, not even when it has the new id: they may have gone on in the chat of whoever had
 * the number before. Where it is not certain whose chat it is, the chat stays as it is.
 *
 * Notices can come in the wrong order. One about a number that the person has left again must not bring it back.
 *
 * Returns the chats that changed, or null when we do not know this customer.
 */
export async function changeNumber(db: PrismaClient, at: Place, notice: NewNumber): Promise<{ chats: string[]; meetings: Meeting[] } | null> {
  const { organizationId, whatsappNumberId, canJoin } = at;
  const { previousUserId, userId, from, waId } = notice;
  const here = { organizationId, whatsappNumberId };
  const include = { contact: true } as const;
  type Chat = Prisma.ConversationGetPayload<{ include: typeof include }>;
  const done = await inLongTx(db, async (tx): Promise<{ chats: string[]; meetings: Meeting[]; found?: string; others?: string[] } | null> => {
    // Two notices about one person at the same time: the second one has to see what the first one did.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${identityLock(organizationId)}))::text`;
    if (previousUserId) {
      await tx.customerIdChange.createMany({ data: [{ ...here, previousUserId, userId, at: notice.at }], skipDuplicates: true });
    }
    const isDone = (conversation: Prisma.ConversationWhereInput) =>
      tx.chatEvent.findFirst({ where: { organizationId, sourceId: userId, kind: { in: CHANGES }, conversation }, select: { id: true } });
    const isTheirs = async ({ customerUserId, contactId }: Chat): Promise<boolean> =>
      customerUserId ? customerUserId === previousUserId : !(await isSomebodyElses(tx, { ...here, contactId }, previousUserId ?? userId));
    const byId = previousUserId ? await tx.conversation.findFirst({ where: { ...here, customerUserId: previousUserId }, include }) : null;
    // The notice came twice. Whoever has the old number by now is somebody else.
    if (!byId && (await isDone({ whatsappNumberId }))) return { chats: [], meetings: [] };
    const byNumber = from ? await tx.conversation.findFirst({ where: { ...here, contact: { waId: from } }, include }) : null;
    const found = byId ?? (byNumber && (await isTheirs(byNumber)) ? byNumber : null);

    const holder = waId ? await tx.contact.findUnique({ where: { organizationId_waId: { organizationId, waId } } }) : null;
    const newer = await newestIdOf(tx, here, userId);
    const idNow = newer ?? userId;
    const withNewId = await tx.conversation.findMany({ where: { organizationId, customerUserId: idNow }, include });
    await noteBefore(tx, organizationId, userId, [
      ...(holder && holder.id !== found?.contactId ? [holder.id] : []),
      ...(newer ? [] : withNewId.filter((c) => !isHidden(c.contact)).map((c) => c.contactId)),
    ]);
    if (!found) return byNumber ? { chats: [], meetings: [{ result: 'contradiction' }] } : null;

    const meetings: Meeting[] = [];
    // Their other chat on this number: under the old phone number, already known to wait for this one, or changed by
    // the same notice to another number of ours.
    const olds: (Chat & { isMoved: boolean })[] = [];
    const second = await tx.chatEvent.findFirst({ where: { organizationId, conversationId: found.id, kind: SECOND_CHAT } });
    const candidates = await tx.conversation.findMany({
      where: {
        ...here,
        id: { not: found.id },
        OR: [
          { id: { in: [byNumber?.id, second?.sourceId].flatMap((id) => id ?? []) } },
          { events: { some: { sourceId: userId, kind: { in: CHANGES } } } },
          ...(previousUserId ? [{ customerUserId: previousUserId }] : []),
        ],
      },
      include,
    });
    for (const old of candidates) {
      const isMoved = !!(await isDone({ contactId: old.contactId }));
      const isOldNumber = isHidden(old.contact) || (from ? old.contact.waId === from : old.contact.waId !== waId);
      if (isMoved || (isOldNumber && (await isTheirs(old)))) olds.push({ ...old, isMoved });
      else {
        meetings.push({ result: 'contradiction' });
        const ids = [found.id, old.id];
        await tx.chatEvent.deleteMany({ where: { kind: { in: [SECOND_CHAT, JOIN_LATER] }, conversationId: { in: ids }, sourceId: { in: ids } } });
      }
    }

    // One chat on each number of ours has the new id.
    const hasNewId = new Set(withNewId.map((c) => c.whatsappNumberId));
    const changed: string[] = [];
    /** Takes the old number and id from the chats of this contact. Those that may be somebody else's stay behind with it. */
    const moveOn = async (chat: Chat): Promise<void> => {
      await lockContact(tx, chat.contactId);
      const contact = await tx.contact.findUniqueOrThrow({ where: { id: chat.contactId }, include: { conversations: { include: { events: { where: { kind: TWO_PEOPLE } } } } } });
      const isOld = (c: Conversation): boolean => c.id === chat.id || (!!previousUserId && c.customerUserId === previousUserId);
      const isShared = contact.conversations.some((c) => c.events.length || (c.customerUserId && !isOld(c)));
      const theirs = contact.conversations.filter((c) => isOld(c) || !isShared);
      const standIn = isHidden(contact) && !isShared ? contact.waId : hiddenKey(chat !== found || withNewId.length || isShared ? `${idNow} ${chat.id}` : idNow);
      const isFree = !newer && chat === found && waId && (!holder || (holder.id === contact.id && !isShared));
      const data = { waId: isFree ? waId : standIn };
      if (isShared) {
        const { name, profileName, username } = contact;
        const own = await tx.contact.create({ data: { organizationId, name, profileName, username, ...data } });
        const ids = theirs.map((c) => c.id);
        // Whoever had the number before may have begun these chats. Away from the others nobody could tell any more.
        if (await isSomebodyElses(tx, { ...here, contactId: contact.id }, previousUserId ?? userId)) {
          await tx.chatEvent.createMany({
            data: ids.map((conversationId) => ({ organizationId, conversationId, kind: TWO_PEOPLE, sourceId: userId, at: new Date() })),
            skipDuplicates: true,
          });
        }
        await tx.conversation.updateMany({ where: { id: { in: ids } }, data: { contactId: own.id } });
        await forgetIfUnused(tx, contact.id, own.id);
      } else await tx.contact.update({ where: { id: contact.id }, data });
      for (const c of theirs) {
        changed.push(c.id);
        if (!isOld(c)) continue;
        await tx.conversation.update({ where: { id: c.id }, data: { customerUserId: hasNewId.has(c.whatsappNumberId) ? null : idNow } });
        hasNewId.add(c.whatsappNumberId);
      }
    };
    for (const chat of [found, ...olds.filter((o) => !o.isMoved)]) if (!changed.includes(chat.id)) await moveOn(chat);

    const knewNumber = [found, ...olds].some((c) => !isHidden(c.contact));
    const kind: ChatEventKind = waId ? 'NUMBER_CHANGED' : knewNumber ? 'NUMBER_HIDDEN' : 'ID_CHANGED';
    await tx.chatEvent.createMany({
      data: changed.map((conversationId) => ({ organizationId, conversationId, kind, at: notice.at, sourceId: userId })),
      skipDuplicates: true,
    });
    if (!canJoin) return { chats: changed, meetings };

    // Their first message with the new id can be faster than this notice. When it came without a number, it has opened a chat of its own.
    const first = withNewId.filter((c) => c.whatsappNumberId === whatsappNumberId && c.id !== found.id && isHidden(c.contact));
    const others = [...new Set([...olds, ...first].map((c) => c.id))];
    // Written down first: the number is gone from here on, also when joining has to be tried again later.
    await noteSecondChats(tx, organizationId, others.map((other): [string, string] => [found.id, other]));
    return { chats: changed, meetings, found: found.id, others };
  });
  if (!done) return null;
  const { meetings } = done;
  const chats = new Set(done.chats);
  let id = done.found!;
  for (const other of done.others ?? []) {
    const meeting = await joinPair(db, organizationId, [id, other]);
    if (!meeting) continue;
    meetings.push(meeting);
    if (meeting.result === 'waits') for (const one of meeting.chats) chats.add(one);
    if (meeting.result !== 'joined') continue;
    id = meeting.kept;
    chats.add(meeting.kept);
    chats.delete(meeting.gone);
  }
  return { chats: [...chats], meetings };
}

/** Remember who had the new number before. A contact that has it from an earlier notice about this person is theirs. */
async function noteBefore(tx: Prisma.TransactionClient, organizationId: string, userId: string, contactIds: string[]): Promise<void> {
  const chats = await tx.conversation.findMany({
    where: { organizationId, contactId: { in: contactIds }, contact: { conversations: { none: { events: { some: { sourceId: userId, kind: { in: CHANGES } } } } } } },
    select: { id: true },
  });
  await tx.chatEvent.createMany({
    data: chats.map((c) => ({ organizationId, conversationId: c.id, kind: BEFORE_THEM, at: new Date(), sourceId: userId })),
    skipDuplicates: true,
  });
}
