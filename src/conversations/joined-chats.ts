import { ConflictException, Logger } from '@nestjs/common';
import { ConversationStatus, MessageDirection, Prisma, Role, type PrismaClient } from '@prisma/client';
import { STORED_MEDIA_PREFIX } from 'src/media/media-url.service';
import { inLongTx, LONG_TX, tookTooLong } from './again';
import { takeAlong } from './contact-permission';
import { isHidden } from './hidden-number';
import { DELETED_MESSAGE } from './message-label';
import { keepReminder, takeReminders } from './reminder';

/**
 * One customer can have two chats on one of our numbers: one from when we knew their phone number, one from when
 * they hid it. This file is the only place that makes one chat of them.
 *
 * Call it only on Meta's proof that both are the same person. It decides who reads what, so a guess would show one
 * customer's words to the colleague of another.
 */

/** Both chats say that there is another one, until somebody gives them to the same person. */
export const SECOND_CHAT = 'SECOND_CHAT';
/** Stands next to SECOND_CHAT when joining took too long, with the time of the last try. */
export const JOIN_LATER = 'JOIN_LATER';
/** `sourceId` is the chat that is gone. */
export const JOINED = 'JOINED';
/**
 * Meta told us that the user id in `sourceId` came with a new phone number, and this chat was under that number
 * already. So it is with whoever had the number before. Nobody sees this line.
 */
export const BEFORE_THEM = 'BEFORE_THEM';
/**
 * Somebody with another user id went on in this chat: its phone number belongs to somebody else now, and the chat
 * holds the words of two people. Nobody sees this line, and it is never joined with another chat.
 */
export const TWO_PEOPLE = 'TWO_PEOPLE';
/** Meta told us that the user id in `sourceId` is new, and that this is the chat of that person. */
export const CHANGES: ChatEventKind[] = ['NUMBER_HIDDEN', 'NUMBER_CHANGED', 'ID_CHANGED'];
/** A page leaves out what it does not know. */
export type ChatEventKind = 'NUMBER_HIDDEN' | 'NUMBER_CHANGED' | 'ID_CHANGED';
/** Kept for the app itself, not for people. */
export const NOT_SHOWN = ['ID_CHANGED', BEFORE_THEM, TWO_PEOPLE, JOIN_LATER];

export type Meeting =
  | { result: 'joined'; kept: string; gone: string; /** Who saw the one that is gone. */ viewers: string[] }
  | { result: 'waits'; chats: string[]; isNew: boolean }
  | { result: 'contradiction' };

interface Side {
  /** Null also for somebody who has left the team. */
  holder: string | null;
  /** Given out by the app, and nobody on the team has done anything in it. */
  isUntouched: boolean;
}

/**
 * Who has the chat afterwards: a user id, or null for nobody. Undefined when one of the two people would read
 * what they could not read before. Then a person has to decide.
 */
export function holderAfter(older: Side, newer: Side, worksOnNumber: (userId: string) => boolean): string | null | undefined {
  if (older.holder === newer.holder) return older.holder;
  if (!older.holder || !newer.holder) {
    const only = (older.holder ?? newer.holder)!;
    return worksOnNumber(only) ? only : undefined; // else they cannot see the chat that nobody has
  }
  // The app gave the second one to somebody else, because it could not know whose customer this is.
  return newer.isUntouched && worksOnNumber(older.holder) ? older.holder : undefined;
}

const later = (a: Date | null, b: Date | null): Date | null => (!a || (b && b > a) ? b : a);
const earlier = (a: Date | null, b: Date | null): Date | null => (!a || (b && b < a) ? b : a);

/** The numbers of one business account. Only among them can user ids be compared. */
export async function sameAccount(tx: Prisma.TransactionClient, whatsappNumberId: string): Promise<Prisma.WhatsAppNumberWhereInput> {
  const { wabaId } = await tx.whatsAppNumber.findUniqueOrThrow({ where: { id: whatsappNumberId }, select: { wabaId: true } });
  return wabaId ? { wabaId } : { id: whatsappNumberId };
}

/** The contact has another user id already, or had its phone number before this person, so it is somebody else. */
export async function isSomebodyElses(
  tx: Prisma.TransactionClient,
  { organizationId, contactId, whatsappNumberId }: { organizationId: string; contactId: string; whatsappNumberId: string },
  userId: string,
): Promise<boolean> {
  const other = await tx.conversation.findFirst({
    where: {
      organizationId,
      contactId,
      AND: [{ customerUserId: { not: null } }, { customerUserId: { not: userId } }],
      whatsappNumber: await sameAccount(tx, whatsappNumberId),
    },
    select: { id: true },
  });
  if (other) return true;
  const about = { organizationId, sourceId: userId };
  const isKnownAs = [{ kind: TWO_PEOPLE }, { kind: BEFORE_THEM, sourceId: userId }];
  if (await tx.chatEvent.findFirst({ where: { organizationId, conversation: { contactId }, OR: isKnownAs }, select: { id: true } })) return true;
  // The notice did not say the number. It gave its own chats what we know, so another one with a number is not theirs.
  const contact = await tx.contact.findUniqueOrThrow({ where: { id: contactId }, select: { waId: true } });
  if (isHidden(contact)) return false;
  const changed = await tx.chatEvent.findMany({ where: { ...about, kind: { in: CHANGES } }, select: { conversation: { select: { contactId: true } } } });
  return changed.length > 0 && !changed.some((c) => c.conversation.contactId === contactId);
}

type Pair = [string, string];

/** Say in both chats that there is another one. Returns how many lines are new. */
export async function noteSecondChats(tx: Pick<Prisma.TransactionClient, 'chatEvent'>, organizationId: string, pairs: Pair[]): Promise<number> {
  const at = new Date();
  const { count } = await tx.chatEvent.createMany({
    data: pairs.flatMap(([a, b]) => [
      { organizationId, conversationId: a, kind: SECOND_CHAT, sourceId: b, at },
      { organizationId, conversationId: b, kind: SECOND_CHAT, sourceId: a, at },
    ]),
    skipDuplicates: true,
  });
  return count;
}

/** While one pair is joined, all other live events wait. A pair that takes too long must not do that again and again. */
const NEXT_TRY_MS = 60 * 60_000;
/** Somebody waits for the answer when they give a chat away, and their next click waits for this one. */
const BY_HAND = { nextTryMs: 60_000, timeout: 15_000 };

/**
 * One chat of two. When it takes too long both stay as they were. The customer's first message after an hour tries
 * again (joinIfWaiting), or at once whoever gives one of the chats to somebody (`isByHand`).
 */
export async function joinPair(db: PrismaClient, organizationId: string, ids: Pair, isByHand = false): Promise<Meeting | null> {
  const later = { organizationId, kind: JOIN_LATER, conversationId: { in: ids }, sourceId: { in: ids } };
  const triedSince = new Date(Date.now() - (isByHand ? BY_HAND.nextTryMs : NEXT_TRY_MS));
  if (await db.chatEvent.findFirst({ where: { ...later, at: { gt: triedSince } }, select: { id: true } })) {
    return { result: 'waits', chats: ids, isNew: false };
  }
  try {
    return await inLongTx(db, (tx) => joinChats(tx, organizationId, ids), isByHand ? { ...LONG_TX, timeout: Math.min(LONG_TX.timeout, BY_HAND.timeout) } : LONG_TX);
  } catch (err) {
    if (!tookTooLong(err)) throw err;
    new Logger('joinPair').error('Joining two chats took too long. It is tried again when the customer writes in an hour or later.');
    const at = new Date();
    const isNew = await db.$transaction(async (tx) => {
      const { count } = await tx.chatEvent.updateMany({ where: later, data: { at } });
      if (count) return false;
      await tellAgain(tx, organizationId, ids);
      await tx.chatEvent.createMany({
        data: [ids, [ids[1], ids[0]]].map(([conversationId, sourceId]) => ({ organizationId, conversationId: conversationId!, kind: JOIN_LATER, sourceId: sourceId!, at })),
        skipDuplicates: true,
      });
      return true;
    });
    return { result: 'waits', chats: ids, isNew };
  }
}

/** What the line about the second chat says has changed. A page asks for the lines again when there is a new one. */
async function tellAgain(tx: Prisma.TransactionClient, organizationId: string, ids: Pair): Promise<void> {
  await tx.chatEvent.deleteMany({ where: { kind: SECOND_CHAT, conversationId: { in: ids }, sourceId: { in: ids } } });
  await noteSecondChats(tx, organizationId, [ids]);
}

/** Null when there are no two chats of one number to join any more. */
async function joinChats(tx: Prisma.TransactionClient, organizationId: string, ids: Pair): Promise<Meeting | null> {
  // The strongest lock: whoever stores a message, a note, a label or a new assignment meanwhile holds a weak one,
  // so we wait for them and see it, and those who come later wait for us. An assignment that only changes hands
  // needs its own.
  await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "ConversationAssignment" WHERE "conversationId" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  const [older, newer] = await tx.conversation.findMany({
    where: { id: { in: ids }, organizationId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      contact: true,
      assignment: { include: { reminder: true } },
      unreadMark: true,
      whatsappNumber: { select: { assignments: { select: { userId: true } } } },
      _count: { select: { notes: true, labels: true, reminderEvents: true } },
    },
  });
  const forget = () => tx.chatEvent.deleteMany({ where: { conversationId: { in: ids }, kind: { in: [SECOND_CHAT, JOIN_LATER] }, sourceId: { in: ids } } });
  if (!older || !newer || older.whatsappNumberId !== newer.whatsappNumberId) {
    await forget();
    return null;
  }
  const [kept, gone] = [older.id, newer.id];
  // Reactions belong to a message.
  await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "conversationId" = ${gone} ORDER BY "id" FOR UPDATE`;

  // The contact that stays: the one with the number, or else the one with the newest user id.
  const known = [older, newer].find((c) => !isHidden(c.contact)) ?? (newer.customerUserId ? newer : older);
  const other = known === older ? newer : older;
  if (!isHidden(other.contact)) {
    await forget(); // two numbers are two customers
    return null;
  }
  const userId = other.customerUserId ?? known.customerUserId;

  if (userId && ((await isSomebodyElses(tx, known, userId)) || (await isSomebodyElses(tx, other, userId)))) {
    await forget();
    return { result: 'contradiction' };
  }

  const members = await tx.membership.findMany({ where: { organizationId }, select: { userId: true, role: true } });
  const roles = new Map(members.map((m) => [m.userId, m.role]));
  const staff = new Set(older.whatsappNumber.assignments.map((a) => a.userId));
  const worksOnNumber = (id: string): boolean => roles.has(id) && (roles.get(id) !== Role.AGENT || staff.has(id));
  const holderOf = (c: typeof older): string | null => (c.assignment && roles.has(c.assignment.userId) ? c.assignment.userId : null);
  const holder = holderAfter(
    { holder: holderOf(older), isUntouched: false },
    { holder: holderOf(newer), isUntouched: await isUntouched(tx, newer) },
    worksOnNumber,
  );
  if (holder === undefined) {
    // Now it waits for a person, and no longer for more time.
    const { count: wasLater } = await tx.chatEvent.deleteMany({ where: { conversationId: { in: ids }, kind: JOIN_LATER, sourceId: { in: ids } } });
    if (wasLater) await tellAgain(tx, organizationId, [kept, gone]);
    const count = await noteSecondChats(tx, organizationId, [[kept, gone]]);
    return { result: 'waits', chats: [kept, gone], isNew: wasLater + count > 0 };
  }

  const holderBefore = holderOf(newer);
  const viewers = members
    .filter((m) => m.role !== Role.AGENT || (newer.assignment ? holderBefore === m.userId : staff.has(m.userId)))
    .map((m) => m.userId);

  // ---------- one chat of two ----------

  await mergeCopies(tx, kept, gone);
  const doubleKeys = await tx.$queryRaw<{ clientId: string }[]>`
    SELECT "clientId" FROM "Message" WHERE "conversationId" IN (${kept}, ${gone}) AND "clientId" IS NOT NULL GROUP BY 1 HAVING count(*) > 1`;
  if (doubleKeys.length) {
    // What a number said by itself still has to say which of those it was.
    await tx.$executeRaw`
      UPDATE "Message" SET "clientId" = CASE WHEN "isAutomatic" THEN "clientId" || ':' || "id" END
      WHERE "conversationId" = ${gone} AND "clientId" = ANY(${doubleKeys.map((d) => d.clientId)})`;
  }
  await tx.$executeRaw`UPDATE "Message" SET "conversationId" = ${kept} WHERE "conversationId" = ${gone}`;
  await tx.conversationNote.updateMany({ where: { conversationId: gone }, data: { conversationId: kept } });
  await tx.$executeRaw`
    INSERT INTO "ConversationLabel" ("conversationId", "labelId")
    SELECT ${kept}, "labelId" FROM "ConversationLabel" WHERE "conversationId" = ${gone} ON CONFLICT DO NOTHING`;
  if (!older.unreadMark) await tx.unreadMark.updateMany({ where: { conversationId: gone }, data: { conversationId: kept } });

  await forget();
  // Another chat that waits for the one that is gone waits for this one now.
  const others = await tx.chatEvent.findMany({ where: { organizationId, kind: SECOND_CHAT, sourceId: gone }, select: { conversationId: true } });
  await tx.chatEvent.deleteMany({ where: { kind: { in: [SECOND_CHAT, JOIN_LATER] }, OR: [{ organizationId, sourceId: gone }, { conversationId: gone }] } });
  await noteSecondChats(tx, organizationId, others.map((c) => [kept, c.conversationId]));
  await tx.$executeRaw`
    UPDATE "ChatEvent" g SET "conversationId" = ${kept}
    WHERE g."conversationId" = ${gone} AND NOT EXISTS (
      SELECT FROM "ChatEvent" k WHERE k."conversationId" = ${kept} AND k."kind" = g."kind" AND k."sourceId" = g."sourceId")`;
  await tx.chatEvent.create({ data: { organizationId, conversationId: kept, kind: JOINED, sourceId: gone, at: new Date() } });
  // Whoever had an email about the one that is gone needs no other.
  await tx.$executeRaw`
    UPDATE "Membership" SET "waitingEmailChats" = array_replace("waitingEmailChats", ${gone}, ${kept})
    WHERE "organizationId" = ${organizationId} AND ${gone} = ANY("waitingEmailChats")`;

  const assignment = [older.assignment, newer.assignment].find((a) => holder && a?.userId === holder);
  const reminders = await takeReminders(tx, ids);
  await tx.conversationAssignment.deleteMany({ where: { conversationId: { in: ids }, id: { not: assignment?.id } } });
  if (assignment) await tx.conversationAssignment.update({ where: { id: assignment.id }, data: { conversationId: kept } });
  const customerWroteAt = later(older.customerWroteAt, newer.customerWroteAt);
  await keepReminder(tx, reminders, { kept, gone, holder, wroteAt: customerWroteAt });

  // Before the other one takes its contact: a number has one chat with each.
  await tx.conversation.delete({ where: { id: gone } });

  // Whoever waited in one of them still waits, also when we answered something in the other one since.
  const waitingSince = earlier(older.waitingSince, newer.waitingSince);
  const handled = later(older.handledUntil, newer.handledUntil);
  if (waitingSince) {
    const answer = await tx.message.findFirst({
      where: { conversationId: kept, direction: MessageDirection.OUTBOUND, isAutomatic: false, type: { not: 'SYSTEM' }, status: { in: ['SENT', 'DELIVERED', 'READ'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true },
    });
    if (answer && answer.createdAt >= waitingSince) await tx.message.update({ where: { id: answer.id }, data: { openFrom: waitingSince } });
  }
  const last = (newer.lastMessageAt?.getTime() ?? 0) > (older.lastMessageAt?.getTime() ?? 0) ? newer : older;
  const lastMessage = last.lastMessageId && (await tx.message.findUnique({ where: { id: last.lastMessageId }, select: { id: true } }));
  const named = later(older.phoneBookNameAt, newer.phoneBookNameAt) === newer.phoneBookNameAt && newer.phoneBookNameAt ? newer : older;
  const isOpen = [older, newer].some((c) => c.status !== ConversationStatus.RESOLVED);
  await tx.conversation.update({
    where: { id: kept },
    data: {
      contactId: known.contactId,
      customerUserId: userId,
      status: isOpen ? ConversationStatus.OPEN : ConversationStatus.RESOLVED,
      unreadCount: older.unreadCount + newer.unreadCount,
      waitingSince,
      handledUntil: waitingSince && handled && handled >= waitingSince ? new Date(waitingSince.getTime() - 1) : handled,
      customerWroteAt,
      replyRefusedAt: later(older.replyRefusedAt, newer.replyRefusedAt),
      numberAskedAt: later(older.numberAskedAt, newer.numberAskedAt),
      lastMessageAt: last.lastMessageAt,
      lastMessagePreview: last.lastMessagePreview,
      lastMessageId: lastMessage ? lastMessage.id : null,
      // Without a time, somebody typed it here.
      phoneBookName: named.phoneBookName ?? (named.phoneBookNameAt ? null : newer.phoneBookName),
      phoneBookNameAt: named.phoneBookNameAt,
    },
  });
  const { name, profileName, username } = known.contact;
  await tx.contact.update({
    where: { id: known.contactId },
    data: {
      name: name ?? other.contact.name,
      profileName: profileName ?? other.contact.profileName,
      username: username ?? other.contact.username,
    },
  });
  await takeAlong(tx, other.contactId, known.contactId);
  return { result: 'joined', kept, gone, viewers };
}

/**
 * A message can be in both when one copy came from the phone. The one that stays takes over what only the other
 * has, and a deleted message stays deleted. Files are deleted by the clean-up (see FileCleanupService).
 */
async function mergeCopies(tx: Prisma.TransactionClient, kept: string, gone: string): Promise<void> {
  // Looked for in one go. Compared with each other, two long chats would take hours when they were just imported and
  // the database does not know yet how long they are.
  const pairs = await tx.$queryRaw<{ k: string; g: string }[]>`
    SELECT max("id") FILTER (WHERE "conversationId" = ${kept}) AS "k", max("id") FILTER (WHERE "conversationId" = ${gone}) AS "g"
    FROM "Message" WHERE "conversationId" IN (${kept}, ${gone}) AND "waMessageId" IS NOT NULL GROUP BY "waMessageId" HAVING count(*) > 1`;
  if (!pairs.length) return;
  const copies = Prisma.sql`"Message" g JOIN unnest(${pairs.map((p) => p.g)}::text[], ${pairs.map((p) => p.k)}::text[]) AS p("g", "k") ON g."id" = p."g"`;
  const isDeleted = (m: 'g' | 'k'): Prisma.Sql => Prisma.raw(`(${m}."type" = 'SYSTEM' AND COALESCE(${m}."metadata"->>'type', '') = '${DELETED_MESSAGE.type}')`);
  await tx.$executeRaw`
    INSERT INTO "FileCleanup" ("conversationId")
    SELECT regexp_replace(f."url", '^.*/', '')
    FROM ${copies} JOIN "Message" k ON k."id" = p."k", LATERAL (VALUES (g."mediaUrl"), (k."mediaUrl")) AS f("url")
    WHERE (${isDeleted('g')} OR ${isDeleted('k')}) AND f."url" LIKE ${`${STORED_MEDIA_PREFIX}%`}
    ON CONFLICT DO NOTHING`;
  await tx.$executeRaw`
    UPDATE "Message" k SET
      "type" = 'SYSTEM', "text" = NULL, "mediaUrl" = NULL, "fileName" = NULL, "metadata" = g."metadata", "customerReaction" = NULL, "ownReaction" = NULL
    FROM ${copies} WHERE k."id" = p."k" AND ${isDeleted('g')}`;
  await tx.$executeRaw`
    UPDATE "Message" k SET
      "mediaUrl" = COALESCE(k."mediaUrl", g."mediaUrl"),
      "fileName" = COALESCE(k."fileName", g."fileName"),
      "importedAt" = CASE WHEN g."importedAt" IS NULL THEN NULL ELSE k."importedAt" END,
      ("text", "editedAt") = (SELECT n."text", n."editedAt" FROM (VALUES (k."text", k."editedAt"), (g."text", g."editedAt")) AS n("text", "editedAt") ORDER BY n."editedAt" DESC NULLS LAST LIMIT 1),
      ("customerReaction", "customerReactionAt") = (SELECT n."e", n."at" FROM (VALUES (k."customerReaction", k."customerReactionAt"), (g."customerReaction", g."customerReactionAt")) AS n("e", "at") ORDER BY n."at" DESC NULLS LAST LIMIT 1),
      ("ownReaction", "ownReactionAt") = (SELECT n."e", n."at" FROM (VALUES (k."ownReaction", k."ownReactionAt"), (g."ownReaction", g."ownReactionAt")) AS n("e", "at") ORDER BY n."at" DESC NULLS LAST LIMIT 1)
    FROM ${copies} WHERE k."id" = p."k" AND NOT ${isDeleted('g')} AND NOT ${isDeleted('k')}`;
  await tx.$executeRaw`UPDATE "SentReaction" r SET "messageId" = p."k" FROM ${copies} WHERE r."messageId" = g."id"`;
  await tx.$executeRaw`DELETE FROM "Message" WHERE "id" = ANY(${pairs.map((p) => p.g)}::text[])`;
}

/** The app gave this chat to somebody, and since then only the customer has done anything in it. */
async function isUntouched(
  tx: Prisma.TransactionClient,
  c: Prisma.ConversationGetPayload<{ include: { assignment: { include: { reminder: true } }; unreadMark: true; _count: { select: { notes: true; labels: true; reminderEvents: true } } } }>,
): Promise<boolean> {
  if (!c.assignment?.isAutomatic || c.assignment.assignedById || c.unreadMark || c._count.notes || c._count.labels) return false;
  if (c.assignment.reminder || c._count.reminderEvents) return false; // one that is over has left a line
  if (c.status !== ConversationStatus.OPEN || c.handledUntil) return false;
  const done = await tx.message.count({
    where: {
      conversationId: c.id,
      OR: [
        { direction: MessageDirection.OUTBOUND, isAutomatic: false },
        { sentReactions: { some: {} } },
        { ownReaction: { not: null } },
      ],
    },
  });
  return done === 0;
}

/** The chat was joined to another one while somebody sent something there. The app reads the code and sends it again. */
export const chatJoined = (): ConflictException =>
  new ConflictException({ statusCode: 409, error: 'Conflict', code: 'CHAT_JOINED', message: 'This chat has just changed, so nothing was sent.' });

/** The chat that a chat with this id was joined to. */
export async function joinedInto(tx: Pick<Prisma.TransactionClient, 'chatEvent'>, organizationId: string, goneId: string): Promise<string | null> {
  const joined = await tx.chatEvent.findFirst({ where: { organizationId, kind: JOINED, sourceId: goneId }, select: { conversationId: true } });
  return joined?.conversationId ?? null;
}
