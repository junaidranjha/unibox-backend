import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApprovedCategory,
  ConversationStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  OutageResult,
  Prisma,
  Role,
  type Contact,
  type Conversation,
  type Message,
  WhatsAppProvider,
  type WhatsAppNumber,
} from '@prisma/client';
import type { Env } from 'src/config/env.schema';
import { MediaUrlService } from 'src/media/media-url.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { AD_TERMS, isAdLimit, OUTCOME_UNKNOWN, wantsAdTerms } from 'src/whatsapp/send-error';
import type { Address } from 'src/whatsapp/whatsapp.types';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { PaginatedResult } from 'src/common/dto/pagination.dto';
import { automaticKind } from 'src/number-hours/automatic';
import { copyHeldNames } from './held-names';
import { isInGap, missingFrom, type Missed } from 'src/whatsapp-numbers/number-outages';
import type { HistoricalMessage } from './imported-chats.service';
import { addressOf, changeNumber, findCustomer, isKnown, newerIdOf, putUnder, reveal, type CustomerIds, type NewNumber } from './customer-identity';
import { HAS_NUMBER, isHidden, NAMELESS, shownContact, tailIn } from './hidden-number';
import { again, againAfterDeadlock, holdStill, LONG_TX, whileNobodyMoves } from './again';
import { checkPermission } from './contact-permission';
import { chatJoined, JOINED, joinedInto, JOIN_LATER, joinPair, NOT_SHOWN, SECOND_CHAT, TWO_PEOPLE, type Meeting } from './joined-chats';
import { contactsOf, isMetaNotice, locationOf, quotedIdOf, tappedText } from './message-content';
import { oneWay, sameNumber } from './same-number';
import { NEWEST_REACTION, reactionBy } from './sent-reactions';
import { canViewConversation, visibleConversationsWhere } from './conversation-visibility';
import {
  DELETED_MESSAGE,
  expectsReply,
  isDeleted,
  isMediaPlaceholder,
  messageLabel,
  previewOf,
  readableText,
} from './message-label';
import { endReminderEarly, notPutAside, REMINDER, underReminders } from './reminder';
import { gotAnother, lockedUnanswered } from './unanswered';
import { clearMark, LOOKS_UNREAD, markOwner, UNREAD_MARK } from './unread-mark';
import type {
  ChatEventDto,
  ChatGapDto,
  ConversationCountsDto,
  ConversationDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  MessageDto,
  QuotedMessageDto,
  ReplyBlock,
  UpdateUnreadDto,
} from './dto/conversation.dto';

/**
 * Statuses each new status may replace, so late or repeated provider events cannot move a message
 * backwards. A delivery receipt outranks an earlier FAILED, because it proves the message arrived.
 */
const REPLACEABLE_STATUSES: Record<MessageStatus, MessageStatus[]> = {
  PENDING: [],
  SENT: [MessageStatus.PENDING],
  FAILED: [MessageStatus.PENDING, MessageStatus.SENT],
  DELIVERED: [MessageStatus.PENDING, MessageStatus.SENT, MessageStatus.FAILED],
  READ: [
    MessageStatus.PENDING,
    MessageStatus.SENT,
    MessageStatus.FAILED,
    MessageStatus.DELIVERED,
  ],
};

/** A send still pending after this long was interrupted, for example by a server restart. */
const PENDING_LIMIT_MS = 2 * 60_000;
/** An event about a message sent elsewhere is matched to our own sends of the last few minutes. */
const ECHO_WINDOW_MS = 10 * 60_000;

/** How long WhatsApp allows replies after a customer wrote. */
const REPLY_WINDOW_MS = 24 * 60 * 60_000;
/**
 * How long to remember a deletion or reaction that came before its message. Longer than an import takes,
 * and than providers keep sending an event again.
 */
const KEEP_EARLY_MS = 7 * 24 * 60 * 60_000;

/** More of a person's chats than this do not come back at one time. The others keep their usual place. */
const BACK_ON_TOP = 100;

const SENDER = { sentBy: { select: { name: true } } } satisfies Prisma.MessageInclude;
/** What people see of a message. */
const MESSAGE_INCLUDE = { ...SENDER, sentReactions: NEWEST_REACTION } satisfies Prisma.MessageInclude;
/** `emoji` is null when it was taken back. */
interface Reaction {
  from: 'customer' | 'own';
  emoji: string | null;
  at: Date;
}
type MessageRow = Message & Partial<Prisma.MessageGetPayload<{ select: typeof MESSAGE_INCLUDE }>>;
/** An older message as the gateway of a QR number has it. */
export interface GatewayMessage {
  organizationId: string;
  waMessageId: string;
  direction: MessageDirection;
  type: MessageType;
  text?: string;
  mediaUrl?: string;
  timestamp: Date;
  metadata?: Prisma.InputJsonValue;
}

/** Storing hundreds of older messages at once can take longer than Prisma's usual 5 seconds. */
export const IMPORT_TX = LONG_TX;

/** When the customer was last asked for their number, by a message that WhatsApp did not refuse. */
async function noteAsked(db: Prisma.TransactionClient, conversationId: string): Promise<void> {
  const asked = await db.message.findFirst({
    where: { conversationId, asksForNumber: true, status: { not: MessageStatus.FAILED } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  await db.conversation.update({ where: { id: conversationId }, data: { numberAskedAt: asked?.createdAt ?? null } });
}

/** Greetings and away messages leave a phone within seconds. Nobody types that fast. */
const AUTOMATIC_SECONDS = 5;
/** The time we store can be this far from the time of sending (see sentAt in the webhooks processor). */
const ARRIVAL_MS = 2 * 60_000;

/** What has to be known of a message that was just copied from a phone. */
export type AddedMessage = Pick<Message, 'conversationId' | 'direction' | 'type' | 'metadata' | 'createdAt'>;

/** The newest answer that left. What a phone sent by itself is none. */
const lastReply = (conversationId: string) =>
  ({
    where: {
      conversationId,
      direction: MessageDirection.OUTBOUND,
      type: { not: MessageType.SYSTEM },
      isAutomatic: false,
      status: { in: [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ] },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, openFrom: true },
  }) satisfies Prisma.MessageFindFirstArgs;

/** The most in one answer when somebody goes straight to an old message. The page asks again for the rest. */
const MESSAGES_BACK = 1000;

/** The most lines about what happened to a chat. */
const EVENTS = 200;

/** An answer to one of several messages can leave the later ones open. */
const answeredUntil = (reply: { createdAt: Date; openFrom: Date | null } | null): number =>
  reply?.openFrom ? reply.openFrom.getTime() - 1 : reply?.createdAt.getTime() ?? 0;

const CONVERSATION_INCLUDE = {
  contact: true,
  assignment: {
    include: { user: { select: { name: true } }, assignedBy: { select: { name: true } }, reminder: REMINDER },
  },
  lastMessage: {
    select: {
      id: true,
      direction: true,
      status: true,
      errorMessage: true,
      updatedAt: true,
      createdAt: true,
      sentByUserId: true,
      isAutomatic: true,
      clientId: true,
      ...SENDER,
    },
  },
  unreadMark: UNREAD_MARK,
  labels: { include: { label: true }, orderBy: { label: { name: 'asc' } } },
  events: { where: { kind: { notIn: NOT_SHOWN } }, orderBy: [{ at: 'desc' }, { id: 'desc' }], take: 1, select: { id: true } },
  _count: { select: { events: { where: { kind: SECOND_CHAT } } } },
  whatsappNumber: { select: { provider: true, onPhoneApp: true, createdAt: true, phoneImport: { select: { startedAt: true } } } },
  notes: {
    include: { author: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
    take: 1,
  },
} satisfies Prisma.ConversationInclude;

export type ConversationRow = Prisma.ConversationGetPayload<{ include: typeof CONVERSATION_INCLUDE }>;

export const isUniqueViolation = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** A message of ours before it is sent. */
interface Outgoing {
  conversationId: string;
  organizationId: string;
  /** Null: the number says it by itself. That answers nobody, so the chat stays as it is. */
  sentByUserId: string | null;
  type?: MessageType;
  text?: string;
  mediaUrl?: string;
  fileName?: string;
  clientId?: string;
  quotedWaId?: string;
  asksForNumber?: boolean;
  /** `afterId` and `agreed`: what whoever sends this has seen and said (see SendApprovedDto). */
  approved?: { id: string; values: Record<string, string>; category: ApprovedCategory; afterId?: string | null; agreed?: boolean };
}

/** Somebody we write to first: a phone number, or a known customer who hides theirs, by the id WhatsApp gave this business. */
export type NewRecipient =
  /** `isPrivate`: the name is only for this chat. On a contact, everybody sees it who has a chat with this customer. */
  | { waId: string; name?: string; isPrivate?: boolean }
  | { contactId: string; userId: string };

/** What has to be stored together with a new chat, such as that the customer agreed. */
export type AlongsideFirst = (tx: Prisma.TransactionClient, chat: { conversationId: string; contactId: string }) => Promise<unknown>;

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaUrls: MediaUrlService,
    private readonly realtime: RealtimeGateway,
    private readonly config?: ConfigService<Env, true>,
  ) {}

  /** Two chats of one person become one only while hidden numbers are switched on. */
  get canJoin(): boolean {
    return !!this.config?.get('HIDDEN_NUMBERS_ENABLED', { infer: true });
  }

  // ---------- queries ----------

  async list(
    user: AuthenticatedUser,
    query: ListConversationsQueryDto,
  ): Promise<PaginatedResult<ConversationDto>> {
    const where = this.buildListFilter(user, query);
    // This person's chats that came back stand on top until opened, wherever the time decides the order.
    const isByTime = !query.q && !['needs-reply', 'reminders'].includes(query.scope ?? 'all');
    const back = isByTime
      ? await this.prisma.conversation.findMany({
          where: { AND: [where, { assignment: { reminder: { userId: user.userId, returnedAt: { not: null } } } }] },
          include: CONVERSATION_INCLUDE,
          orderBy: [{ assignment: { reminder: { returnedAt: 'desc' } } }, { id: 'desc' }],
          take: BACK_ON_TOP,
        })
      : [];
    const from = (query.page - 1) * query.limit;
    const onTop = back.slice(from, from + query.limit);
    const [total, others] = await this.prisma.$transaction([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where: back.length > 0 ? { AND: [where, { id: { notIn: back.map((c) => c.id) } }] } : where,
        include: CONVERSATION_INCLUDE,
        orderBy:
          query.scope === 'needs-reply'
            ? [{ waitingSince: 'asc' }, { id: 'asc' }]
            : query.scope === 'reminders'
              ? [{ assignment: { reminder: { at: 'asc' } } }, { id: 'asc' }]
              : [
                // A chat somebody gave you may be old, and must not wait unseen below the others.
                ...(query.scope === 'mine' ? [{ assignment: { isNew: 'desc' as const } }] : []),
                { lastMessageAt: { sort: 'desc', nulls: 'last' } },
                { id: 'desc' },
              ],
        skip: Math.max(0, from - back.length),
        take: query.limit - onTop.length,
      }),
    ]);
    const rows = [...onTop, ...others];
    const matches = await this.matchedTexts(rows.map((c) => c.id), query.q);
    return {
      data: rows.map((c) => ({ ...this.toDto(c), matchedText: matches.get(c.id) })),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.limit)),
      },
    };
  }

  /** A chat that was joined to another one leads there, for old links. The answer then has another id. */
  async get(user: AuthenticatedUser, id: string): Promise<ConversationDto> {
    return this.toDto(await this.loadCurrent(user, id));
  }

  /** The same customer's chats on other numbers, as far as this user may see them. */
  async related(user: AuthenticatedUser, id: string): Promise<ConversationDto[]> {
    const conv = await this.loadAccessible(user, id);
    const rows = await this.prisma.conversation.findMany({
      where: { AND: [visibleConversationsWhere(user), { contactId: conv.contactId, id: { not: id } }] },
      include: CONVERSATION_INCLUDE,
      orderBy: { lastMessageAt: { sort: 'desc', nulls: 'last' } },
      take: 10,
    });
    return rows.map((c) => this.toDto(c));
  }

  async counts(user: AuthenticatedUser): Promise<ConversationCountsDto> {
    const visible: Prisma.ConversationWhereInput = { AND: [visibleConversationsWhere(user), notPutAside(user.userId)] };
    const given: Prisma.ConversationWhereInput = {
      assignment: { userId: user.userId, isNew: true },
    };
    const [unread, needsReply, givenToYou, givenAndRead, mentions, reminders] = await Promise.all([
      this.prisma.conversation.groupBy({
        by: ['whatsappNumberId'],
        where: { AND: [visible, LOOKS_UNREAD] },
        _count: { _all: true },
      }),
      this.prisma.conversation.count({ where: { AND: [visible, { waitingSince: { not: null } }] } }),
      this.prisma.conversation.groupBy({
        by: ['whatsappNumberId'],
        where: { AND: [visible, given] },
        _count: { _all: true },
      }),
      this.prisma.conversation.count({ where: { AND: [visible, given, { NOT: LOOKS_UNREAD }] } }),
      this.prisma.conversationNote.findMany({
        where: {
          organizationId: user.organizationId,
          mentions: { some: { userId: user.userId, seenAt: null } },
          conversation: visible,
        },
        select: { conversationId: true },
        distinct: ['conversationId'],
        take: 500,
      }),
      this.prisma.conversation.groupBy({
        by: ['whatsappNumberId'],
        where: { AND: [visibleConversationsWhere(user), underReminders(new Date())] },
        _count: { _all: true },
      }),
    ]);
    const unreadChats = unread.reduce((sum, n) => sum + n._count._all, 0);
    return {
      unreadByNumber: Object.fromEntries(unread.map((n) => [n.whatsappNumberId, n._count._all])),
      unread: unreadChats,
      needsReply,
      givenByNumber: Object.fromEntries(givenToYou.map((n) => [n.whatsappNumberId, n._count._all])),
      attention: unreadChats + givenAndRead,
      mentions: mentions.map((m) => m.conversationId),
      remindersByNumber: Object.fromEntries(reminders.map((n) => [n.whatsappNumberId, n._count._all])),
    };
  }

  async listMessages(
    user: AuthenticatedUser,
    conversationId: string,
    query: ListMessagesQueryDto,
  ): Promise<MessageDto[]> {
    await this.loadAccessible(user, conversationId);

    const cursor = query.before
      ? await this.prisma.message.findFirst({
          where: { id: query.before, conversationId },
          select: { createdAt: true, id: true },
        })
      : null;
    const start = query.from
      ? await this.prisma.message.findFirst({
          where: { id: query.from, conversationId },
          select: { createdAt: true, id: true },
        })
      : null;
    if (query.from && !start) throw new NotFoundException('This message is no longer available.');

    const messages = await this.prisma.message.findMany({
      where: {
        conversationId,
        organizationId: user.organizationId,
        // Imported messages often share a second, so the id breaks ties.
        AND: [
          cursor
            ? {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
              }
            : {},
          start
            ? {
                OR: [
                  { createdAt: { gt: start.createdAt } },
                  { createdAt: start.createdAt, id: { gte: start.id } },
                ],
              }
            : {},
        ],
      },
      include: MESSAGE_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: start ? MESSAGES_BACK : query.limit,
    });

    return this.messagesToDto(messages.reverse());
  }

  /**
   * When the number of this chat did not work, as far as that matters here: messages of that time were
   * added to the chat later, or may still be missing.
   */
  async gaps(user: AuthenticatedUser, id: string): Promise<ChatGapDto[]> {
    const { whatsappNumberId } = await this.loadAccessible(user, id);
    const outages = await this.prisma.numberOutage.findMany({
      where: { organizationId: user.organizationId, whatsappNumberId, endedAt: { not: null }, result: { not: null } },
      orderBy: { endedAt: 'desc' },
      take: 20,
      include: { checker: { select: { name: true } } },
    });
    const gaps = await Promise.all(
      outages.map(async (o): Promise<ChatGapDto | null> => {
        const [from, to] = [missingFrom(o), o.endedAt!];
        const isFetched = o.result === OutageResult.ALL || o.result === OutageResult.PART;
        const matters = await this.prisma.message.findFirst({
          // Not in the chat of somebody who wrote for the first time after it.
          where: { conversationId: id, createdAt: isFetched ? { gt: from, lte: to } : { lte: to } },
          select: { id: true },
        });
        if (!matters) return null;
        const { result, checkedAt, checker } = o;
        return { id: o.id, from, to, result: result!, checkedAt, checkedByName: checkedAt && checker ? checker.name : null };
      }),
    );
    return gaps.filter((g) => g !== null);
  }

  /**
   * This user opened the chat. Clears the unread count for the whole team, and what was only for this user:
   * mentions, a chat they were given, one that came back for them and their own mark. A colleague's mark stays.
   */
  async markRead(user: AuthenticatedUser, conversationId: string): Promise<void> {
    const conv = await this.loadAccessible(user, conversationId);
    await this.prisma.noteMention.updateMany({
      where: { userId: user.userId, seenAt: null, note: { conversationId } },
      data: { seenAt: new Date() },
    });
    const { count: seen } = await this.prisma.conversationAssignment.updateMany({
      where: { conversationId, userId: user.userId, isNew: true },
      data: { isNew: false },
    });
    const { count } = await this.prisma.conversation.updateMany({
      where: { id: conversationId, unreadCount: { gt: 0 } },
      data: { unreadCount: 0 },
    });
    const { count: unmarked } = await this.removeMark(user, conv);
    const { count: back } = await this.prisma.reminder.deleteMany({
      where: { conversationId, userId: user.userId, returnedAt: { not: null } },
    });
    if (count + seen + unmarked + back > 0) await this.publish(conversationId);
  }

  /** Mark a chat as unread or read without opening it, and undo either. */
  async updateUnread(user: AuthenticatedUser, conversationId: string, dto: UpdateUnreadDto): Promise<ConversationDto> {
    const conv = await this.loadAccessible(user, conversationId);
    const { userId } = user;
    if (dto.marked) {
      // One that nobody can clear any more becomes this user's. Anybody else's stays theirs.
      if (conv.unreadMark && !markOwner(conv)) await this.removeMark(user, conv);
      // Marked again: newer than an answer that is just on its way, so that one does not clear it.
      await this.prisma.unreadMark.upsert({
        where: { conversationId },
        create: { conversationId, userId, createdAt: new Date() },
        update: { createdAt: new Date() },
      });
    } else await this.removeMark(user, conv);
    if (dto.count === 0) {
      await this.prisma.conversation.update({ where: { id: conversationId }, data: { unreadCount: 0 } });
    } else if (dto.count) await this.restoreUnread(conversationId, dto.count);
    return this.publish(conversationId);
  }

  private removeMark({ userId }: AuthenticatedUser, conv: ConversationRow): Promise<Prisma.BatchPayload> {
    // Exactly the one we looked at: meanwhile somebody else may have marked it.
    const orphan = conv.unreadMark && !markOwner(conv) ? [{ userId: conv.unreadMark.userId }] : [];
    return this.prisma.unreadMark.deleteMany({ where: { conversationId: conv.id, OR: [{ userId }, ...orphan] } });
  }

  /** Undo "Mark as read". Never more than what the customer wrote since the last answer. */
  private restoreUnread(conversationId: string, before: number): Promise<void> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
      const { unreadCount } = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { unreadCount: true } });
      const reply = await tx.message.findFirst(lastReply(conversationId));
      const written = await tx.message.count({
        where: { conversationId, direction: MessageDirection.INBOUND, ...(reply && { createdAt: { gt: reply.createdAt } }) },
      });
      const count = Math.max(unreadCount, Math.min(unreadCount + before, written));
      await tx.conversation.update({ where: { id: conversationId }, data: { unreadCount: count } });
    });
  }

  async updateStatus(
    user: AuthenticatedUser,
    conversationId: string,
    status: ConversationStatus,
  ): Promise<ConversationDto> {
    await this.loadAccessible(user, conversationId);
    // `handledUntil` stays as it is, so reopening by hand (or undoing "Resolve") brings back exactly
    // the waiting time there was before. A new message moves it instead (see reopen).
    await this.prisma.$transaction(async (tx) => {
      await tx.conversation.update({ where: { id: conversationId }, data: { status } });
      if (status === ConversationStatus.RESOLVED) await tx.reminder.deleteMany({ where: { conversationId } });
    });
    await this.refreshWaiting(conversationId);
    return this.publish(conversationId);
  }

  /**
   * Tell everyone who can see the conversation about its current state, and return that state.
   * Does not check access: callers have already changed the conversation.
   */
  async publish(conversationId: string, event: 'updated' | 'created' = 'updated'): Promise<ConversationDto> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: CONVERSATION_INCLUDE,
    });
    if (!conv) throw new NotFoundException();
    const dto = this.toDto(conv);
    if (event === 'created') this.realtime.emitConversationCreated(conv.organizationId, dto);
    else this.realtime.emitConversationUpdated(conv.organizationId, conv.whatsappNumberId, dto);
    return dto;
  }

  /**
   * Recompute since when the customer has been waiting: their first message that needs an answer
   * after our last delivered reply and after the chat was last dealt with. Call it after every
   * change to messages or status. The row lock makes the last caller see all earlier changes.
   * It is the weaker NO KEY kind: storing a message holds a key lock on this row, and a full lock
   * could deadlock with it.
   */
  async refreshWaiting(conversationId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
      const conv = await tx.conversation.findUnique({
        where: { id: conversationId },
        select: { status: true, handledUntil: true, waitingSince: true },
      });
      if (!conv) return;

      let since: Date | null = null;
      if (conv.status !== ConversationStatus.RESOLVED) {
        const reply = await tx.message.findFirst(lastReply(conversationId));
        const from = Math.max(answeredUntil(reply), conv.handledUntil?.getTime() ?? 0);
        const inbound = await tx.message.findMany({
          where: {
            conversationId,
            direction: MessageDirection.INBOUND,
            createdAt: { gt: new Date(from) },
          },
          orderBy: { createdAt: 'asc' },
          select: { type: true, metadata: true, createdAt: true },
          take: 20,
        });
        since = inbound.find((m) => expectsReply(m.type, m.metadata))?.createdAt ?? null;
      }
      if (since?.getTime() === conv.waitingSince?.getTime()) return;
      await tx.conversation.update({ where: { id: conversationId }, data: { waitingSince: since } });
    });
  }

  /**
   * One message of several was answered, and somebody wants the others to stay in "Needs reply". Stays with the
   * answer, so that it still holds when something is counted again, and ends with the next answer.
   */
  async keepWaiting(user: AuthenticatedUser, conversationId: string, messageId: string): Promise<ConversationDto> {
    await this.loadAccessible(user, conversationId);
    const answer = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, direction: MessageDirection.OUTBOUND },
    });
    if (!answer) throw new NotFoundException();
    const [first] = await this.stillOpen(answer);
    if (first) {
      // Only the newest answer counts, and more can have gone out since. Those to one message leave the others
      // open too, also while they are on their way. One without a quote was for everything.
      const since = await this.prisma.message.findMany({
        where: {
          ...lastReply(conversationId).where,
          id: { not: messageId },
          status: { not: MessageStatus.FAILED },
          createdAt: { gte: answer.createdAt },
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, quotedWaId: true },
      });
      const end = since.findIndex((m) => !m.quotedWaId);
      const ids = (end < 0 ? since : since.slice(0, end)).map((m) => m.id);
      await this.prisma.message.updateMany({ where: { id: { in: [messageId, ...ids] } }, data: { openFrom: first.createdAt } });
      await this.refreshWaiting(conversationId);
    }
    return this.publish(conversationId);
  }

  /**
   * What still waits after an answer that quotes one message: what the customer wrote after that one, was not
   * answered before, and that no message of ours quotes.
   */
  async stillOpen({ id, conversationId, quotedWaId, createdAt }: Message): Promise<{ createdAt: Date }[]> {
    if (!quotedWaId) return [];
    const { where, ...newest } = lastReply(conversationId);
    const [original, before, chat] = await Promise.all([
      this.prisma.message.findFirst({ where: { conversationId, waMessageId: quotedWaId } }),
      this.prisma.message.findFirst({ ...newest, where: { ...where, id: { not: id }, createdAt: { lt: createdAt } } }),
      this.prisma.conversation.findUnique({ where: { id: conversationId }, select: { handledUntil: true } }),
    ]);
    if (!original || !chat) return []; // joined to another one just now: the message has gone out, so this is no failure
    const from = new Date(Math.max(answeredUntil(before), chat.handledUntil?.getTime() ?? 0));
    const later = await this.prisma.message.findMany({
      where: {
        conversationId,
        direction: MessageDirection.INBOUND,
        createdAt: { gt: from, lt: createdAt },
        // As the chat shows them: several can have the same second.
        OR: [{ createdAt: { gt: original.createdAt } }, { createdAt: original.createdAt, id: { gt: original.id } }],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const quoted = await this.prisma.message.findMany({
      where: {
        conversationId,
        direction: MessageDirection.OUTBOUND,
        status: { not: MessageStatus.FAILED },
        quotedWaId: { in: later.flatMap((m) => m.waMessageId ?? []) },
      },
      select: { quotedWaId: true },
    });
    return later.filter((m) => expectsReply(m.type, m.metadata) && !quoted.some((q) => q.quotedWaId === m.waMessageId));
  }

  withReactions(conversationId: string, messageId: string): Promise<MessageRow | null> {
    return this.prisma.message.findFirst({ where: { id: messageId, conversationId }, include: MESSAGE_INCLUDE });
  }

  /** The WhatsApp id of a message somebody wants to quote. Null when that is not possible (any more). */
  async quotableId(conversationId: string, messageId: string): Promise<string | null> {
    const m = await this.prisma.message.findFirst({ where: { id: messageId, conversationId } });
    if (!m || isDeleted(m.type, m.metadata) || m.status === MessageStatus.FAILED) return null;
    return m.waMessageId;
  }

  // ---------- access-control helpers ----------

  /** Returns true if the given user can access a given conversation (see canViewConversation). */
  async userCanAccess(
    user: AuthenticatedUser,
    conv: Pick<Conversation, 'organizationId' | 'whatsappNumberId'> & {
      assignment: { userId: string } | null;
    },
  ): Promise<boolean> {
    if (conv.organizationId !== user.organizationId) return false;
    // Being on the number only matters to agents, and only while nobody is assigned.
    const numberAssignment =
      user.role === Role.AGENT && !conv.assignment
        ? await this.prisma.numberAssignment.findFirst({
            where: {
              organizationId: user.organizationId,
              whatsappNumberId: conv.whatsappNumberId,
              userId: user.userId,
            },
            select: { id: true },
          })
        : null;
    return canViewConversation(user, {
      assigneeId: conv.assignment?.userId ?? null,
      isNumberStaff: !!numberAssignment,
    });
  }

  /**
   * The same, but a chat that was joined to another one leads there. Go on with the id of the answer. Whoever
   * had only the one that is gone has no access, so nothing they wrote for it can go out.
   */
  async loadCurrent(user: AuthenticatedUser, id: string): Promise<ConversationRow> {
    try {
      return await this.loadAccessible(user, id);
    } catch (err) {
      // It can also have been joined while we read it.
      const joined = err instanceof ForbiddenException ? null : await joinedInto(this.prisma, user.organizationId, id);
      if (!joined) throw err;
      return this.loadAccessible(user, joined);
    }
  }

  async loadAccessible(user: AuthenticatedUser, id: string): Promise<ConversationRow> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id },
      include: CONVERSATION_INCLUDE,
    });
    if (!conv || conv.organizationId !== user.organizationId) throw new NotFoundException();
    const ok = await this.userCanAccess(user, conv);
    if (!ok) throw new ForbiddenException('No access to this conversation');
    return conv;
  }

  private buildListFilter(
    user: AuthenticatedUser,
    query: ListConversationsQueryDto,
  ): Prisma.ConversationWhereInput {
    const base = visibleConversationsWhere(user);
    if (query.whatsappNumberId) base.whatsappNumberId = query.whatsappNumberId;
    if (query.status) base.status = query.status;

    switch (query.scope) {
      case 'mine':
        base.assignment = { userId: user.userId };
        break;
      case 'unassigned':
        base.assignment = null;
        base.status = query.status ?? { not: ConversationStatus.RESOLVED }; // finished work needs no owner
        break;
      case 'needs-reply':
        base.waitingSince = { not: null };
        break;
      default:
        break;
    }
    const search = searchFilter(user.organizationId, query.q);
    if (query.scope === 'reminders') return { AND: [base, underReminders(new Date()), search ?? {}] };
    // Whoever searches finds every chat.
    return { AND: [base, search ?? notPutAside(user.userId)] };
  }

  /** For each found chat, the newest message containing the search words, so the list can show it. */
  private async matchedTexts(ids: string[], q: string | undefined): Promise<Map<string, string>> {
    const contains = likePattern(q);
    if (!contains || !searchesText(q) || ids.length === 0) return new Map();
    // Raw, because Prisma's `distinct` would load every matching message.
    const rows = await this.prisma.$queryRaw<
      { conversationId: string; type: MessageType; text: string }[]
    >`
      SELECT DISTINCT ON ("conversationId") "conversationId", "type"::text AS "type", "text"
      FROM "Message"
      WHERE "conversationId" IN (${Prisma.join(ids)})
        AND "type" <> 'SYSTEM'
        AND NOT "isAutomatic"
        AND "text" ILIKE ${`%${contains}%`}
      ORDER BY "conversationId", "createdAt" DESC`;
    const word = cleanSearch(q).toLowerCase();
    const matches = new Map<string, string>();
    for (const m of rows) {
      const text = readableText(m.type, m.text);
      if (!text) continue;
      const at = Math.max(0, text.toLowerCase().indexOf(word) - 24);
      matches.set(m.conversationId, (at > 0 ? '…' : '') + text.slice(at, at + 140));
    }
    return matches;
  }

  // ---------- ingest (used by webhooks + outbound) ----------

  /**
   * Upsert a conversation from an inbound message. Returns the conversation
   * row plus whether the conversation was newly created.
   */
  async upsertFromInbound(params: {
    organizationId: string;
    whatsappNumberId: string;
    profileName?: string;
    /** Null when WhatsApp says there is none. Undefined when it says nothing about it. */
    username?: string | null;
  } & CustomerIds): Promise<{ conversation: Conversation; contact: Contact; created: boolean }> {
    const { waId, userId } = params;
    return whileNobodyMoves(this.prisma, params.organizationId, [userId, waId && oneWay(waId)].filter((key) => !!key) as string[], () => this.findOrOpen(params));
  }

  private async findOrOpen(
    params: { organizationId: string; whatsappNumberId: string; profileName?: string; username?: string | null } & CustomerIds,
  ): Promise<{ conversation: Conversation; contact: Contact; created: boolean }> {
    const { profileName, username } = params;
    // The notice can have come since the event was looked at (see customerOf in webhooks.processor.ts).
    const newer = params.userId && (await newerIdOf(this.prisma, params, params.userId));
    if (newer && (this.canJoin || (await isKnown(this.prisma, params.organizationId, newer)))) params = { ...params, waId: undefined, userId: newer };
    const { userId } = params;
    const { contact, meeting } = await findCustomer(this.prisma, { ...params, canJoin: this.canJoin }, params, { profileName, username });
    const found = await this.chatWith(params, contact);
    await this.announceMeeting(params.organizationId, meeting);
    if (userId && found.conversation.customerUserId !== userId) {
      const { id: conversationId, organizationId, customerUserId: before } = found.conversation;
      if (before) {
        const line = { organizationId, conversationId, kind: TWO_PEOPLE, sourceId: userId, at: new Date() };
        await this.prisma.chatEvent.createMany({ data: [line], skipDuplicates: true });
      }
      await this.prisma.conversation.update({ where: { id: conversationId }, data: { customerUserId: userId } });
      found.conversation.customerUserId = userId;
    }
    if (meeting) return found;
    // Who works on this number can have changed since the two were left apart.
    const id = await this.joinIfWaiting(params.organizationId, found.conversation.id);
    if (id === found.conversation.id) return found;
    const { contact: both, ...conversation } = await this.prisma.conversation.findUniqueOrThrow({ where: { id }, include: { contact: true } });
    return { conversation, contact: both, created: false };
  }

  private async chatWith(
    params: { organizationId: string; whatsappNumberId: string },
    contact: Contact,
  ): Promise<{ conversation: Conversation; contact: Contact; created: boolean }> {
    const existing = await this.prisma.conversation.findUnique({
      where: {
        whatsappNumberId_contactId: {
          whatsappNumberId: params.whatsappNumberId,
          contactId: contact.id,
        },
      },
    });
    if (existing) return { conversation: existing, contact, created: false };

    // Another worker may create it first; then the insert is skipped and we read that row.
    const [inserted] = await this.prisma.conversation.createManyAndReturn({
      data: [
        {
          organizationId: params.organizationId,
          whatsappNumberId: params.whatsappNumberId,
          contactId: contact.id,
          status: ConversationStatus.OPEN,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted) {
      // Now that the chat exists: a name that arrives from here on is copied by PhoneImportService.
      await copyHeldNames(this.prisma, params.whatsappNumberId, [inserted.id]);
      return { conversation: inserted, contact, created: true };
    }
    const conversation = await this.prisma.conversation.findUniqueOrThrow({
      where: {
        whatsappNumberId_contactId: {
          whatsappNumberId: params.whatsappNumberId,
          contactId: contact.id,
        },
      },
    });
    return { conversation, contact, created: false };
  }

  /**
   * Store an inbound message once. The insert decides which delivery of a repeated event wins, even
   * across workers; only that one touches the unread count, status and preview. `timestamp` is when
   * the customer sent it, so a message that arrives late still takes its proper place. A message that
   * so far was only copied from the phone is new here (see claimImported). One that its writer deleted
   * before it came is stored without its content, and is nothing to read or answer.
   */
  async recordInboundMessage(params: {
    conversationId: string;
    organizationId: string;
    waMessageId: string;
    type: MessageType;
    text?: string;
    mediaUrl?: string;
    fileName?: string;
    timestamp: Date;
    metadata?: Prisma.InputJsonValue;
  }): Promise<{ message: Message; created: boolean }> {
    const result = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.deletedMessageId.findFirst({
        where: {
          waMessageId: params.waMessageId,
          whatsappNumber: { conversations: { some: { id: params.conversationId } } },
        },
      });
      const { type, text, mediaUrl, fileName, metadata } = params;
      const [inserted] = await tx.message.createManyAndReturn({
        data: [
          {
            organizationId: params.organizationId,
            conversationId: params.conversationId,
            direction: MessageDirection.INBOUND,
            ...(deleted
              ? { type: MessageType.SYSTEM, metadata: DELETED_MESSAGE }
              : { type, text, mediaUrl, fileName, metadata }),
            status: MessageStatus.DELIVERED,
            waMessageId: params.waMessageId,
            createdAt: params.timestamp,
          },
        ],
        skipDuplicates: true,
      });
      const claimed = inserted ? null : await claimImported(tx, params);
      const message = inserted ?? claimed?.message;
      if (!message) {
        const existing = await tx.message.findUniqueOrThrow({
          where: {
            conversationId_waMessageId: {
              conversationId: params.conversationId,
              waMessageId: params.waMessageId,
            },
          },
        });
        return { message: existing, created: false };
      }
      // One the number missed became new to the team with the import.
      if (!deleted && !claimed?.wasMissed) {
        await reopen(tx, message);
        await tx.conversation.update({
          where: { id: params.conversationId },
          data: { unreadCount: { increment: 1 }, status: ConversationStatus.OPEN },
        });
        await endReminderEarly(tx, message);
      }
      if (!isMetaNotice(message.metadata)) {
        await tx.conversation.updateMany({
          where: {
            id: params.conversationId,
            OR: [{ customerWroteAt: null }, { customerWroteAt: { lt: message.createdAt } }],
          },
          data: { customerWroteAt: message.createdAt },
        });
      }
      if (!inserted) {
        // The import counted everything up to a certain time as dealt with, but this is new.
        await tx.conversation.updateMany({
          where: { id: params.conversationId, handledUntil: { gte: message.createdAt } },
          data: { handledUntil: new Date(message.createdAt.getTime() - 1) },
        });
      }
      await tx.conversation.updateMany({
        where: {
          id: params.conversationId,
          OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: message.createdAt } }],
        },
        data: lastMessageData(message),
      });
      // The phone's greeting may have come before the message that caused it.
      const near = (ms: number): Date => new Date(message.createdAt.getTime() + ms);
      const marked = await markAutomatic(tx, message.conversationId, near(-ARRIVAL_MS), near(ARRIVAL_MS));
      if (marked.some((m) => m.isNew)) {
        await recountUnread(tx, message.conversationId);
        await showWhatSomebodyWrote(tx, message.conversationId);
      }
      return { message, created: true };
    });
    // Also for a repeated event: the first attempt may have failed right after storing the message.
    await this.refreshWaiting(params.conversationId);
    return result;
  }

  /**
   * Store messages of one chat from a gateway's history, and count those the number missed as new. All or
   * none, so that a repeat after a failure still finds them new. Safe to repeat: returns only those that
   * were not stored yet. Any other older message does not count as unread.
   */
  async recordHistory(conversationId: string, messages: GatewayMessage[], missed: Missed): Promise<Message[]> {
    if (messages.length === 0) return [];
    const newest = (all: Message[]): Message => all.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    return this.prisma.$transaction(async (tx) => {
      const added = await tx.message.createManyAndReturn({
        data: messages.map(({ timestamp, ...m }) => ({
          ...m,
          conversationId,
          status: m.direction === MessageDirection.OUTBOUND ? MessageStatus.SENT : MessageStatus.DELIVERED,
          createdAt: timestamp,
        })),
        skipDuplicates: true,
      });
      // Files that an earlier import did not get.
      const isNew = new Set(added.map((m) => m.waMessageId));
      for (const { waMessageId, mediaUrl } of messages) {
        if (!mediaUrl || isNew.has(waMessageId)) continue;
        await tx.message.updateMany({ where: { conversationId, waMessageId, mediaUrl: null }, data: { mediaUrl } });
      }
      // The chat only now: a live event also stores its message first, so the two cannot block each other.
      if (added.length > 0) {
        const last = newest(added);
        await tx.conversation.updateMany({
          where: { id: conversationId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: last.createdAt } }] },
          data: lastMessageData(last),
        });
        await this.markMissed(tx, added, missed);
        await showWhatSomebodyWrote(tx, conversationId);
      }
      return added;
    }, IMPORT_TX);
  }

  /**
   * After importing history into a chat: old messages must not appear as waiting for a reply. Those that
   * customers sent while the number did not work do, and so does whoever was waiting already.
   */
  async settleHistory(conversationId: string, missed: Missed): Promise<void> {
    await this.settle([conversationId], missed.settledAt);
    await this.refreshWaiting(conversationId);
    await this.publish(conversationId);
  }

  /**
   * Count everything before `settledAt` as dealt with on the phone, but never somebody who is waiting and has
   * no answer yet. Call it before older messages are stored too: then none of them can appear as waiting, even
   * when that stops halfway.
   */
  async settle(conversationIds: string[], settledAt: Date): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "Conversation" v SET "handledUntil" = n."until"
      FROM (
        SELECT c."id", LEAST(${settledAt}::timestamp, (
          SELECT MIN(m."createdAt") - interval '1 millisecond' FROM "Message" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'INBOUND'
            -- Came in live, or an earlier import brought it from a time when the number did not work.
            AND (m."createdAt" = c."waitingSince"
              OR (w."onPhoneApp" AND m."importedAt" IS NULL AND m."createdAt" > COALESCE(c."handledUntil", '-infinity')))
            AND m."createdAt" > COALESCE((
              SELECT COALESCE(r."openFrom" - interval '1 millisecond', r."createdAt") FROM "Message" r -- see answeredUntil
              WHERE r."conversationId" = c."id" AND r."direction" = 'OUTBOUND' AND r."type" <> 'SYSTEM' AND NOT r."isAutomatic"
                AND r."status" IN ('SENT', 'DELIVERED', 'READ')
              ORDER BY r."createdAt" DESC LIMIT 1), '-infinity')
        )) AS "until"
        FROM "Conversation" c JOIN "WhatsAppNumber" w ON w."id" = c."whatsappNumberId"
        WHERE c."id" IN (${Prisma.join(conversationIds)})
      ) n
      WHERE v."id" = n."id" AND (v."handledUntil" IS NULL OR v."handledUntil" < n."until")`;
  }

  /**
   * Chats that got messages from a time when the number did not work. For the team they are new only now, so
   * as with a live message a chat counts as unread and a resolved one opens again, unless somebody answered
   * on the phone. Call it in the transaction that stores the messages, with only those that are new: then a
   * repeat counts nothing twice, and a failure in between forgets nobody.
   */
  async markMissed(tx: Prisma.TransactionClient, added: AddedMessage[], { settledAt, until }: Missed): Promise<void> {
    if (!until) return;
    const chats = new Map<string, AddedMessage[]>();
    for (const m of added) {
      if (m.createdAt <= settledAt || m.createdAt > until) continue;
      chats.set(m.conversationId, [...(chats.get(m.conversationId) ?? []), m]);
    }
    // Always in the same order, so that two imports cannot block each other.
    for (const [conversationId, messages] of [...chats].sort(([a], [b]) => (a < b ? -1 : 1))) {
      await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
      await markAutomatic(tx, conversationId, settledAt, until);
      const reply = await tx.message.findFirst(lastReply(conversationId));
      const unanswered = messages.filter(
        (m) =>
          m.direction === MessageDirection.INBOUND &&
          expectsReply(m.type, m.metadata) &&
          (!reply || m.createdAt > reply.createdAt),
      );
      if (unanswered.length > 0) {
        const first = Math.min(...unanswered.map((m) => m.createdAt.getTime()));
        await reopen(tx, { conversationId, createdAt: new Date(first) });
        await tx.conversation.update({
          where: { id: conversationId },
          data: { unreadCount: { increment: unanswered.length } },
        });
        await endReminderEarly(tx, { conversationId, createdAt: new Date(first) });
      }
      if (reply && messages.some((m) => m.direction === MessageDirection.OUTBOUND)) {
        // Whoever answered on the phone has read what came before.
        const unread = await tx.message.count({
          where: { conversationId, direction: MessageDirection.INBOUND, createdAt: { gt: reply.createdAt } },
        });
        await tx.conversation.updateMany({
          where: { id: conversationId, unreadCount: { gt: unread } },
          data: { unreadCount: unread },
        });
        await clearMark(tx, conversationId, reply.createdAt);
      }
    }
  }

  /**
   * Fill in an older photo or file that was stored as a placeholder. Returns null when there is no such
   * placeholder.
   */
  async completePlaceholder(whatsappNumberId: string, file: HistoricalMessage): Promise<MessageRow | null> {
    const { waMessageId, type, text, fileName, metadata } = file;
    const stored = await this.prisma.message.findFirst({
      where: { waMessageId, type: MessageType.SYSTEM, conversation: { whatsappNumberId } },
      select: { id: true, metadata: true },
    });
    if (!stored || !isMediaPlaceholder(stored.metadata)) return null;
    return this.rewrite(stored.id, { type, text, fileName, metadata });
  }

  /**
   * Change the text of a message that its writer edited in WhatsApp. Returns 'unknown' when we do not
   * have the message, and null when there is nothing to change: it was deleted, or a newer edit is stored.
   */
  async editMessage(
    whatsappNumberId: string,
    waMessageId: string,
    edit: { text?: string; editedAt: Date },
  ): Promise<MessageRow | 'unknown' | null> {
    const stored = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId } },
    });
    if (!stored) return 'unknown';
    if (isDeleted(stored.type, stored.metadata)) return null;
    if (stored.editedAt && stored.editedAt > edit.editedAt) return null;
    return this.rewrite(stored.id, { text: edit.text ?? null, editedAt: edit.editedAt });
  }

  /** Remember that a message we do not have was deleted, so that it does not show up later. */
  async rememberDeleted(whatsappNumberId: string, waMessageId: string): Promise<void> {
    await this.prisma.deletedMessageId.createMany({
      data: [{ whatsappNumberId, waMessageId, expiresAt: new Date(Date.now() + KEEP_EARLY_MS) }],
      skipDuplicates: true,
    });
  }

  /** Call after storing messages: removes the content of those whose deletion came first. */
  async applyDeletions(whatsappNumberId: string, waMessageIds: string[]): Promise<void> {
    const deleted = await this.prisma.deletedMessageId.findMany({
      where: { whatsappNumberId, waMessageId: { in: waMessageIds } },
      select: { waMessageId: true },
    });
    for (const { waMessageId } of deleted) await this.deleteMessage(whatsappNumberId, waMessageId);
  }

  /**
   * Remove the content of a message that its writer deleted in WhatsApp. Returns the file to delete, if
   * any. 'unknown' when we do not have the message.
   */
  async deleteMessage(
    whatsappNumberId: string,
    waMessageId: string,
  ): Promise<{ message: MessageRow; mediaUrl: string | null } | 'unknown' | null> {
    const stored = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId } },
    });
    if (!stored) return 'unknown';
    if (isDeleted(stored.type, stored.metadata)) return null;
    const message = await this.rewrite(stored.id, {
      type: MessageType.SYSTEM,
      text: null,
      mediaUrl: null,
      fileName: null,
      metadata: DELETED_MESSAGE,
      customerReaction: null,
      ownReaction: null,
    });
    await this.refreshWaiting(stored.conversationId);
    return { message, mediaUrl: stored.mediaUrl };
  }

  /**
   * Put a reaction under the message it is about, change it, or take it back (`emoji` null). Only that:
   * a reaction is not a message, so the chat stays as it is, also its unread count, its waiting time and
   * the 24 hours for a reply (Meta names only messages and calls there). Null when nothing changed: the
   * message was deleted, a newer reaction is stored, or we do not have the message. Then the reaction is
   * kept for a while, because events can come in any order.
   */
  async setReaction(
    number: Pick<WhatsAppNumber, 'id' | 'organizationId'>,
    waMessageId: string,
    reaction: Reaction,
  ): Promise<MessageRow | null> {
    const { from, emoji } = reaction;
    // WhatsApp gives whole seconds. A finer time of ours would make a real change in that second look older.
    const at = new Date(Math.floor(reaction.at.getTime() / 1000) * 1000);
    const message = await this.putReaction(number.id, waMessageId, { from, emoji, at });
    if (message !== 'unknown') return message;
    const expiresAt = new Date(Date.now() + KEEP_EARLY_MS);
    // One row for each side, with the newest. The same rule as in putReaction.
    await this.prisma.$executeRaw`
      INSERT INTO "EarlyReaction" AS e ("whatsappNumberId", "waMessageId", "isOwn", "organizationId", "emoji", "at", "expiresAt")
      VALUES (${number.id}, ${waMessageId}, ${from === 'own'}, ${number.organizationId}, ${emoji}, ${at}::timestamp, ${expiresAt}::timestamp)
      ON CONFLICT ("whatsappNumberId", "waMessageId", "isOwn")
      DO UPDATE SET "emoji" = EXCLUDED."emoji", "at" = EXCLUDED."at", "expiresAt" = EXCLUDED."expiresAt"
      WHERE e."at" < EXCLUDED."at" OR (e."at" = EXCLUDED."at" AND (EXCLUDED."emoji" IS NULL OR e."emoji" IS NOT NULL))`;
    // The message may have been stored meanwhile, by somebody who did not see this row yet.
    return (await this.applyEarlyReactions({ whatsappNumberId: number.id, waMessageId })).at(-1) ?? null;
  }

  /** Call after storing messages: shows the reactions that came before them. */
  async applyEarlyReactions(where: Prisma.EarlyReactionWhereInput): Promise<MessageRow[]> {
    const early = await this.prisma.earlyReaction.findMany({ where: { ...where, expiresAt: { gt: new Date() } } });
    const changed: MessageRow[] = [];
    for (const { whatsappNumberId, waMessageId, isOwn, emoji, at } of early) {
      const message = await this.putReaction(whatsappNumberId, waMessageId, { from: isOwn ? 'own' : 'customer', emoji, at });
      if (message === 'unknown') continue;
      // Only what was shown: another one of the same second may have replaced it in the meantime.
      await this.prisma.earlyReaction.deleteMany({ where: { whatsappNumberId, waMessageId, isOwn, at, emoji } });
      if (message) changed.push(message);
    }
    return changed;
  }

  private async putReaction(
    whatsappNumberId: string,
    waMessageId: string,
    { from, emoji, at }: Reaction,
  ): Promise<MessageRow | 'unknown' | null> {
    const stored = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId } },
      select: { id: true, type: true, metadata: true },
    });
    if (!stored) return 'unknown';
    if (isDeleted(stored.type, stored.metadata)) return null;
    // The time is compared in the write itself, because two events can be handled at once. Times are whole
    // seconds. In the same second, taking back wins: an event that comes again must not undo it.
    const { count } =
      from === 'customer'
        ? await this.prisma.message.updateMany({
            where: {
              id: stored.id,
              OR: [
                { customerReactionAt: null },
                { customerReactionAt: { lt: at } },
                { customerReactionAt: at, ...(emoji ? { customerReaction: { not: null } } : {}) },
              ],
            },
            data: { customerReaction: emoji, customerReactionAt: at },
          })
        : await this.prisma.message.updateMany({
            where: {
              id: stored.id,
              OR: [
                { ownReactionAt: null },
                { ownReactionAt: { lt: at } },
                { ownReactionAt: at, ...(emoji ? { ownReaction: { not: null } } : {}) },
              ],
            },
            data: { ownReaction: emoji, ownReactionAt: at },
          });
    if (count === 0) return null;
    return this.prisma.message.findUnique({ where: { id: stored.id }, include: MESSAGE_INCLUDE });
  }

  private async rewrite(id: string, data: Prisma.MessageUncheckedUpdateInput): Promise<MessageRow> {
    const message = await this.prisma.message.update({ where: { id }, data, include: MESSAGE_INCLUDE });
    await this.prisma.conversation.updateMany({
      where: { id: message.conversationId, lastMessageId: id },
      data: { lastMessagePreview: previewOf(message.type, message.text, message.metadata) },
    });
    return message;
  }

  /**
   * Record a message this number sent outside ingeniousTrio, such as from the phone. If it is really one of
   * our own sends coming back, no second message is created; a send whose outcome was unknown is
   * confirmed instead. Returns null when there is nothing new.
   *
   * `mayBeOurs` is false when the provider never reports messages sent through it. That is Meta: it
   * only reports those from the phone and its linked devices, so an identical text is a second message.
   */
  async recordSentElsewhere(params: {
    conversationId: string;
    organizationId: string;
    waMessageId: string;
    type: MessageType;
    text?: string;
    mediaUrl?: string;
    fileName?: string;
    timestamp: Date;
    metadata?: Prisma.InputJsonValue;
    mayBeOurs?: boolean;
  }): Promise<{ message: MessageRow; created: boolean } | null> {
    const { conversationId, waMessageId } = params;
    const known = await this.prisma.message.findFirst({
      where: { conversationId, waMessageId },
      select: { importedAt: true },
    });
    if (known) {
      const claimed = known.importedAt && (await claimImported(this.prisma, params));
      return claimed ? this.announceSentElsewhere(claimed.message) : null;
    }

    const candidates = params.mayBeOurs === false ? [] : await this.prisma.message.findMany({
      where: {
        conversationId,
        direction: MessageDirection.OUTBOUND,
        waMessageId: null,
        type: params.type,
        text: params.text || null,
        createdAt: { gt: new Date(Date.now() - ECHO_WINDOW_MS) },
        OR: [
          { status: MessageStatus.PENDING },
          { status: MessageStatus.FAILED, canRetry: false },
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, status: true, createdAt: true },
      take: 50,
    });
    // A send in progress is the likely source. Older identical ones with an unknown outcome come next.
    const own =
      candidates.find((m) => m.status === MessageStatus.PENDING && !isInterrupted(m)) ??
      candidates[0];
    if (own) return { message: await this.markMessageSent(own.id, waMessageId), created: false };

    const [message] = await this.prisma.message.createManyAndReturn({
      data: [
        {
          organizationId: params.organizationId,
          conversationId,
          direction: MessageDirection.OUTBOUND,
          type: params.type,
          text: params.text,
          mediaUrl: params.mediaUrl,
          fileName: params.fileName,
          status: MessageStatus.SENT,
          waMessageId,
          metadata: params.metadata,
          createdAt: params.timestamp,
        },
      ],
      skipDuplicates: true,
    });
    return message ? this.announceSentElsewhere(message) : null;
  }

  private async announceSentElsewhere(message: Message): Promise<{ message: Message; created: true }> {
    const { conversationId, createdAt } = message;
    await this.prisma.$transaction(async (tx) => {
      const isAutomatic = (await markAutomatic(tx, conversationId, createdAt, createdAt)).some((m) => m.id === message.id);
      // A phone that greets by itself has not read the chat, and must not hide in the list what the customer asked.
      if (isAutomatic) return;
      await tx.conversation.updateMany({
        where: { id: conversationId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: createdAt } }] },
        data: { ...lastMessageData(message), unreadCount: 0 },
      });
      await clearMark(tx, conversationId, createdAt);
    });
    await this.refreshWaiting(conversationId);
    return { message, created: true };
  }

  /**
   * Store an outgoing message before it is sent. With a `clientId` seen before in this conversation
   * it returns that message instead, so a repeated request does not send twice.
   */
  async recordOutboundPlaceholder(params: Outgoing): Promise<{ message: MessageRow; created: boolean }> {
    const { conversationId, clientId } = params;
    try {
      return { message: await againAfterDeadlock(() => this.prisma.$transaction((tx) => this.storeOutgoing(tx, params))), created: true };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && ['P2003', 'P2025'].includes(err.code)) {
        throw chatJoined();
      }
      if (!clientId || !isUniqueViolation(err)) throw err;
      const message = await this.prisma.message.findUnique({
        where: { conversationId_clientId: { conversationId, clientId } },
        include: MESSAGE_INCLUDE,
      });
      if (!message) throw chatJoined(); // it moved on with the others just now
      return { message, created: false };
    }
  }

  private async storeOutgoing(tx: Prisma.TransactionClient, params: Outgoing): Promise<MessageRow> {
    const { conversationId, clientId, approved } = params;
    if (approved) {
      const other = await lockedUnanswered(tx, conversationId);
      if (other && other.id !== approved.afterId && other.clientId !== clientId) throw gotAnother(other);
      await checkPermission(tx, conversationId, { agreed: approved.agreed, userId: params.sentByUserId });
    }
    const created = await tx.message.create({
      data: {
        organizationId: params.organizationId,
        conversationId,
        direction: MessageDirection.OUTBOUND,
        type: params.type ?? MessageType.TEXT,
        text: params.text || null,
        mediaUrl: params.mediaUrl,
        fileName: params.fileName,
        clientId,
        quotedWaId: params.quotedWaId,
        asksForNumber: params.asksForNumber,
        approvedMessageId: approved?.id,
        approvedValues: approved?.values,
        approvedCategory: approved?.category,
        status: MessageStatus.PENDING,
        sentByUserId: params.sentByUserId,
        isAutomatic: !params.sentByUserId,
      },
      include: MESSAGE_INCLUDE,
    });
    if (created.isAutomatic) return created; // in the list, the customer's question stays
    await reopen(tx, created);
    if (params.asksForNumber) {
      const { count } = await tx.conversation.updateMany({
        where: { id: conversationId, numberAskedAt: null },
        data: { numberAskedAt: created.createdAt },
      });
      if (count === 0) throw new ConflictException('Somebody already asked this customer for their number.');
    }
    await tx.conversation.update({
      where: { id: conversationId },
      data: {
        ...lastMessageData(created),
        unreadCount: 0,
        status: ConversationStatus.OPEN,
      },
    });
    return created;
  }

  /**
   * Open a chat with somebody who has none on this number, for whoever writes first, together with that message:
   * both or nothing. `alongside` belongs to the same step. Null when there is a chat by now: only one can be first.
   */
  async openWith({ to, ...params }: Omit<Outgoing, 'conversationId' | 'sentByUserId'> & {
    whatsappNumberId: string;
    sentByUserId: string;
    to: NewRecipient;
    alongside: AlongsideFirst;
  }): Promise<MessageRow | null> {
    const { organizationId, whatsappNumberId, sentByUserId: userId, alongside, ...message } = params;
    return again(() => this.prisma.$transaction(async (tx) => {
      await holdStill(tx, organizationId, ['userId' in to ? to.userId : oneWay(to.waId)]);
      if ('waId' in to && (await tx.conversation.count({ where: { whatsappNumberId, contact: { waId: { in: sameNumber(to.waId) } } } }))) return null;
      const known = 'waId' in to && (await tx.contact.findUnique({ where: { organizationId_waId: { organizationId, waId: to.waId } }, select: { id: true } }));
      // Others may know them by another name, or are not to learn this one.
      const nameHere = 'waId' in to && (to.isPrivate || known) ? to.name : undefined;
      const contact = 'waId' in to
        ? await tx.contact.upsert({ where: { organizationId_waId: { organizationId, waId: to.waId } }, create: { organizationId, waId: to.waId, name: nameHere ? undefined : to.name }, update: {} })
        : await tx.contact.findFirst({ where: { organizationId, id: to.contactId, conversations: { some: { customerUserId: to.userId } } } });
      // Until the chat is stored, nobody may take this contact for unused.
      const isThere = contact && (await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Contact" WHERE "id" = ${contact.id} FOR KEY SHARE`).length > 0;
      if (!isThere || ('userId' in to && !isHidden(contact))) throw new ConflictException('Nothing was sent, because something about this customer has just changed. Look for them again.');
      const customerUserId = 'userId' in to ? to.userId : null;
      const [chat] = await tx.conversation.createManyAndReturn({
        data: [{ organizationId, whatsappNumberId, contactId: contact.id, customerUserId, phoneBookName: nameHere }],
        skipDuplicates: true,
      });
      if (!chat) return null;
      const conversationId = chat.id;
      await copyHeldNames(tx, whatsappNumberId, [conversationId]);
      await tx.conversationAssignment.create({ data: { organizationId, conversationId, userId, assignedById: userId } });
      await alongside(tx, { conversationId, contactId: contact.id });
      return this.storeOutgoing(tx, { ...message, organizationId, conversationId, sentByUserId: userId });
    }, LONG_TX));
  }

  /**
   * WhatsApp answered our first message with the customer's own id, which can differ from the number we wrote to.
   * Their answers come under that id, so this chat has to be found by it (see putUnder).
   */
  async learnWaId({ id, organizationId, whatsappNumberId }: Pick<Conversation, 'id' | 'organizationId' | 'whatsappNumberId'>, waId: string): Promise<void> {
    await again(() => this.prisma.$transaction(async (tx) => {
      await holdStill(tx, organizationId, [oneWay(waId)]);
      const conv = await tx.conversation.findFirst({ where: { id, organizationId, whatsappNumberId }, include: { contact: true } });
      if (conv && !isHidden(conv.contact)) await putUnder(tx, conv, waId);
    }, LONG_TX));
  }

  /**
   * Take a failed message for another attempt. Only one caller can win, and only while the provider
   * is known to have refused it. Returns null otherwise. An approved one is not taken when the customer got another
   * one since.
   */
  async claimForRetry(conversationId: string, messageId: string): Promise<MessageRow | null> {
    return againAfterDeadlock(() => this.prisma.$transaction(async (tx) => {
      const before = await tx.message.findFirst({ where: { id: messageId, conversationId }, select: { approvedMessageId: true, createdAt: true } });
      if (before?.approvedMessageId) {
        const other = await lockedUnanswered(tx, conversationId);
        // What stood in another chat until the two were joined was not there for whoever sent this one.
        const isNew = other && (other.createdAt > before.createdAt || (await tx.chatEvent.count({ where: { conversationId, kind: JOINED, at: { gt: before.createdAt } } })) > 0);
        if (isNew) throw gotAnother(other);
        await checkPermission(tx, conversationId); // noted with the first try
      }
      const { count } = await tx.message.updateMany({
        where: {
          id: messageId,
          conversationId,
          direction: MessageDirection.OUTBOUND,
          status: MessageStatus.FAILED,
          canRetry: true,
          isAutomatic: false, // by then it would say the wrong thing
        },
        // It is sent now, so it belongs after anything the customer wrote in between.
        data: {
          status: MessageStatus.PENDING,
          canRetry: false,
          errorMessage: null,
          waMessageId: null,
          openFrom: null, // somebody can have answered the rest since, so it is asked again
          createdAt: new Date(),
        },
      });
      if (count === 0) return null;
      const message = await tx.message.findUniqueOrThrow({
        where: { id: messageId },
        include: MESSAGE_INCLUDE,
      });
      await tx.conversation.update({ where: { id: conversationId }, data: lastMessageData(message) });
      if (message.asksForNumber) await noteAsked(tx, conversationId);
      return message;
    }));
  }

  async markMessageSent(messageId: string, waMessageId: string): Promise<MessageRow> {
    const accepted = { errorMessage: null, canRetry: false };
    let message: MessageRow;
    try {
      message = await this.prisma.message.update({
        where: { id: messageId },
        data: { ...accepted, waMessageId },
        include: MESSAGE_INCLUDE,
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      message = await this.takeOverProviderId(messageId, waMessageId);
    }
    // A fast delivery receipt may already have moved it past SENT.
    const { count } = await this.prisma.message.updateMany({
      where: { id: messageId, status: { in: [MessageStatus.PENDING, MessageStatus.FAILED] } },
      data: { status: MessageStatus.SENT },
    });
    if (count > 0) message = { ...message, status: MessageStatus.SENT };
    // Only now has the chat an answer. One that WhatsApp refuses leaves the mark.
    if (!message.isAutomatic) await clearMark(this.prisma, message.conversationId, message.createdAt);
    await this.refreshWaiting(message.conversationId);
    // A customer can be faster with a reaction than the provider with its answer.
    const { conversationId } = message;
    const reacted = await this.applyEarlyReactions({
      waMessageId,
      whatsappNumber: { conversations: { some: { id: conversationId } } },
    });
    return reacted.at(-1) ?? message;
  }

  /**
   * The provider's own event about this send was matched to another row first: stored as a message
   * sent elsewhere, or taken for an older identical message whose outcome was unknown. The provider's
   * answer to the request is certain, so the id, with any receipt already applied, belongs here.
   */
  private async takeOverProviderId(messageId: string, waMessageId: string): Promise<MessageRow> {
    return this.prisma.$transaction(async (tx) => {
      const { conversationId } = await tx.message.findUniqueOrThrow({
        where: { id: messageId },
        select: { conversationId: true },
      });
      const holder = await tx.message.findFirst({
        where: { conversationId, waMessageId, id: { not: messageId } },
        select: { id: true, status: true, sentByUserId: true, clientId: true },
      });
      if (holder && (holder.sentByUserId || holder.clientId)) {
        await tx.message.update({
          where: { id: holder.id },
          data: {
            waMessageId: null,
            status: MessageStatus.FAILED,
            errorMessage: OUTCOME_UNKNOWN,
            canRetry: false,
          },
        });
      } else if (holder) {
        await tx.message.delete({ where: { id: holder.id } });
      }
      const message = await tx.message.update({
        where: { id: messageId },
        data: {
          waMessageId,
          errorMessage: null,
          canRetry: false,
          ...(holder ? { status: holder.status } : {}),
        },
        include: MESSAGE_INCLUDE,
      });
      // Deleting the holder cleared the pointer if it was the newest message.
      await tx.conversation.updateMany({
        where: { id: conversationId, lastMessageId: null },
        data: { lastMessageId: messageId },
      });
      return message;
    });
  }

  async markMessageFailed(
    messageId: string,
    failure: { reason: string; canRetry: boolean; code?: number },
  ): Promise<MessageRow> {
    await this.prisma.message.updateMany({
      // An event may have confirmed the message while we were still waiting for an answer.
      where: { id: messageId, status: MessageStatus.PENDING },
      data: {
        status: MessageStatus.FAILED,
        errorMessage: failure.reason.slice(0, 500),
        canRetry: failure.canRetry,
        ...(isAdLimit(failure.code) && { adRefusedAt: new Date() }),
      },
    });
    const message = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
      include: MESSAGE_INCLUDE,
    });
    await this.refreshWaiting(message.conversationId);
    if (message.asksForNumber) await noteAsked(this.prisma, message.conversationId);
    return message;
  }

  /** Add the downloaded file of a photo, voice note or document that arrived earlier. */
  async attachMedia(messageId: string, mediaUrl: string): Promise<MessageRow | null> {
    const { count } = await this.prisma.message.updateMany({
      where: { id: messageId, mediaUrl: null, type: { not: MessageType.SYSTEM } }, // not once deleted
      data: { mediaUrl },
    });
    if (count === 0) return null;
    return this.prisma.message.findUnique({ where: { id: messageId }, include: MESSAGE_INCLUDE });
  }

  /**
   * Apply a provider status to a message on the given number. Returns null when nothing changed:
   * unknown message, repeated status, or one that would move it backwards. Database errors throw so
   * the webhook job is retried.
   */
  async updateMessageStatus(
    whatsappNumberId: string,
    waMessageId: string,
    status: MessageStatus,
    failure?: { reason: string; canRetry: boolean; code?: number },
  ): Promise<MessageRow | null> {
    const replaceable = { status: { in: REPLACEABLE_STATUSES[status] } };
    const target = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId }, ...replaceable },
      select: { id: true, status: true, approvedCategory: true },
    });
    if (!target) return null;
    const why = failure && wantsAdTerms(failure.code, target.approvedCategory) ? AD_TERMS : failure;
    // Re-check the status in the write itself, in case another worker changed it since the read.
    const { count } = await this.prisma.message.updateMany({
      where: { id: target.id, ...replaceable },
      data: {
        status,
        errorMessage: why?.reason ?? null,
        canRetry: why?.canRetry ?? false,
        ...(isAdLimit(failure?.code) && { adRefusedAt: new Date() }),
      },
    });
    if (count === 0) return null;
    const message = await this.prisma.message.findUnique({
      where: { id: target.id },
      include: MESSAGE_INCLUDE,
    });
    // A late failure means the customer is still waiting; a receipt after a failure means they are not.
    if (message && [status, target.status].includes(MessageStatus.FAILED)) {
      await this.refreshWaiting(message.conversationId);
      if (message.asksForNumber) await noteAsked(this.prisma, message.conversationId);
      await this.publish(message.conversationId);
    }
    return message;
  }

  /**
   * WhatsApp says who took a message of ours. Keep their id for a chat that has none yet, and the number of
   * somebody who hid it. An older receipt must not bring back an id that has changed, so it replaces nothing.
   */
  async noteRecipient(organizationId: string, conversationId: string, { waId, userId }: CustomerIds): Promise<void> {
    if (userId) await whileNobodyMoves(this.prisma, organizationId, [userId, ...(waId ? [oneWay(waId)] : [])], () => this.noteId(conversationId, { waId, userId }));
  }

  private async noteId(conversationId: string, { waId, userId }: CustomerIds & { userId: string }): Promise<void> {
    // A chat that has neither a number nor an id lost both by a change, so an id for it can only be the old one.
    const chat = await this.prisma.conversation.findFirst({ where: { id: conversationId, customerUserId: null, contact: HAS_NUMBER }, include: { contact: true } });
    if (chat) {
      // The chat has moved on to another number since that message.
      if (waId && !sameNumber(chat.contact.waId).includes(waId)) return;
      if (await newerIdOf(this.prisma, chat, userId)) return;
      // They have a chat of their own here. One id in two chats would let their messages land in either.
      const { organizationId, whatsappNumberId } = chat;
      const own = await this.prisma.conversation.findFirst({ where: { organizationId, whatsappNumberId, customerUserId: userId }, select: { id: true } });
      if (own) return waId ? this.learnNumber(own.id, { waId, userId }) : undefined;
      await this.prisma.conversation.updateMany({ where: { id: conversationId, customerUserId: null, contact: HAS_NUMBER }, data: { customerUserId: userId } });
    }
    if (waId) await this.learnNumber(conversationId, { waId, userId });
  }

  /** The number of a customer who had none here. `userId` proves that it is theirs (see reveal). */
  async learnNumber(conversationId: string, { waId, userId }: Required<CustomerIds>): Promise<void> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, customerUserId: userId },
      include: { contact: true },
    });
    if (!conv || !isHidden(conv.contact)) return;
    const { contact, meeting } = await reveal(this.prisma, { ...conv, canJoin: this.canJoin }, conv.contact, waId, userId);
    await this.announceMeeting(conv.organizationId, meeting);
    if (!meeting && !isHidden(contact)) await this.publish(conversationId);
  }

  /** Meta says that a customer has another phone number. */
  async changeNumber(number: Pick<WhatsAppNumber, 'id' | 'organizationId'>, notice: NewNumber): Promise<void> {
    const at = { organizationId: number.organizationId, whatsappNumberId: number.id, canJoin: this.canJoin };
    const changed = await changeNumber(this.prisma, at, notice);
    for (const meeting of changed?.meetings ?? []) await this.announceMeeting(number.organizationId, meeting);
    for (const id of changed?.chats ?? []) await this.publish(id);
  }

  /**
   * The customer has a second chat with this number, and somebody was given a chat, or the customer wrote again.
   * The two may become one now. Returns the id of the chat afterwards.
   */
  async joinIfWaiting(organizationId: string, conversationId: string, isByHand = false): Promise<string> {
    if (!this.canJoin) return conversationId;
    const waiting = await this.prisma.chatEvent.findFirst({ where: { organizationId, conversationId, kind: SECOND_CHAT } });
    if (!waiting) return conversationId;
    try {
      const meeting = await joinPair(this.prisma, organizationId, [conversationId, waiting.sourceId], isByHand);
      await this.announceMeeting(organizationId, meeting);
      return meeting?.result === 'joined' ? meeting.kept : conversationId;
    } catch (err) {
      // Whatever was to be done with the chat is done all the same. The customer's next message tries again.
      this.logger.error(`Two chats not joined: ${(err as Error).message}`);
      return conversationId;
    }
  }

  private async announceMeeting(organizationId: string, meeting: Meeting | null | undefined): Promise<void> {
    if (meeting?.result === 'joined') {
      this.realtime.emitChatsJoined(organizationId, meeting);
      await this.publish(meeting.kept);
    } else if (meeting?.result === 'waits' && meeting.isNew) {
      for (const id of meeting.chats) await this.publish(id);
    } else if (meeting?.result === 'contradiction') {
      this.logger.warn('Two chats not joined: they can be with two people');
    }
  }

  /** Where an answer goes right now. By a message of the chat, because that stays the same when chats are joined. */
  async addressOf(messageId: string): Promise<Address> {
    const { conversation } = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
      select: { conversation: { select: { customerUserId: true, contact: { select: { waId: true } } } } },
    });
    return addressOf(conversation);
  }

  /** What happened to a chat besides messages: to its customer, and its reminders. Newest last. */
  async events(user: AuthenticatedUser, conversationId: string): Promise<ChatEventDto[]> {
    await this.loadAccessible(user, conversationId);
    const where = { organizationId: user.organizationId, conversationId };
    const [ofCustomer, ofReminders] = await Promise.all([
      this.prisma.chatEvent.findMany({ where: { ...where, kind: { notIn: NOT_SHOWN } }, orderBy: { at: 'desc' }, take: EVENTS }),
      this.prisma.conversationEvent.findMany({
        where,
        include: { user: { select: { name: true } }, by: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: EVENTS,
      }),
    ]);
    // Nobody can do anything about a second chat that only takes too long to join.
    const later = ofCustomer.some((e) => e.kind === SECOND_CHAT)
      ? await this.prisma.chatEvent.findMany({ where: { ...where, kind: JOIN_LATER }, select: { sourceId: true } })
      : [];
    const isLater = (e: (typeof ofCustomer)[number]): boolean => e.kind === SECOND_CHAT && later.some((l) => l.sourceId === e.sourceId);
    const all: ChatEventDto[] = [
      ...ofCustomer.map((e) => ({ id: e.id, kind: isLater(e) ? JOIN_LATER : e.kind, at: e.at })),
      ...ofReminders.map(({ id, kind, createdAt, userId, user: person, askedAt, byUserId, by }) => ({
        id,
        kind,
        at: createdAt,
        reminder: { userId, userName: person?.name ?? null, askedAt, byUserId, byUserName: by?.name ?? null },
      })),
    ];
    return all.sort((a, b) => a.at.getTime() - b.at.getTime()).slice(-EVENTS);
  }

  /**
   * WhatsApp refused a reply because the customer has not written to this number in time, whatever we
   * thought. Nobody can answer from here until they write again.
   */
  async closeReplyWindow({ conversationId, createdAt }: Pick<Message, 'conversationId' | 'createdAt'>): Promise<void> {
    await this.prisma.conversation.updateMany({
      where: { id: conversationId, OR: [{ replyRefusedAt: null }, { replyRefusedAt: { lt: createdAt } }] },
      data: { replyRefusedAt: createdAt },
    });
  }

  // ---------- mapping ----------

  toDto(conv: ConversationRow): ConversationDto {
    const { contact, assignment, lastMessage: last, notes, labels } = conv;
    const [note] = notes;
    const given = !!assignment?.assignedById && assignment.assignedById !== assignment.userId;
    const { limit, block } = replyLimit(conv);
    const reminder = assignment?.reminder;
    const marker = markOwner(conv);
    return {
      id: conv.id,
      whatsappNumberId: conv.whatsappNumberId,
      status: conv.status,
      lastMessageAt: conv.lastMessageAt,
      lastMessagePreview: conv.lastMessagePreview,
      lastEventId: conv.events[0]?.id ?? null,
      lastMessage: last
        ? {
            id: last.id,
            direction: last.direction,
            status: isInterrupted(last) ? MessageStatus.FAILED : last.status,
            unconfirmed: isUnconfirmed(last),
            sentByUserId: last.sentByUserId,
            senderName: last.sentBy?.name ?? null,
            automatic: automaticKind(last),
          }
        : null,
      lastNote:
        note && (!conv.lastMessageAt || note.createdAt > conv.lastMessageAt)
          ? {
              text: note.text,
              authorId: note.authorId,
              authorName: note.author.name,
              createdAt: note.createdAt,
            }
          : null,
      unreadCount: conv.unreadCount,
      unreadMark: conv.unreadMark ? { userId: marker?.userId ?? null, userName: marker?.name ?? null } : null,
      waitingSince: conv.waitingSince,
      canReply: !block,
      canReplyUntil: block ? null : limit,
      replyBlock: block,
      labels: labels.map(({ label }) => ({ id: label.id, name: label.name })),
      contact: shownContact(conv, conv._count.events > 0),
      assignment: assignment
        ? {
            userId: assignment.userId,
            userName: assignment.user.name,
            assignedAt: assignment.assignedAt,
            givenById: given ? assignment.assignedById : null,
            givenByName: given ? assignment.assignedBy?.name ?? null : null,
            isNew: assignment.isNew,
          }
        : null,
      // An older version of this server could give the chat to somebody else and leave it.
      reminder:
        reminder && reminder.userId === assignment?.userId
          ? { userId: reminder.userId, userName: reminder.user.name, at: reminder.at, setAt: reminder.setAt, returnedAt: reminder.returnedAt }
          : null,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    };
  }

  async messageToDto(message: MessageRow): Promise<MessageDto> {
    const [dto] = await this.messagesToDto([message]);
    return dto!;
  }

  /** All of one chat. With what they quote, which can be older than all of them. */
  private async messagesToDto(messages: MessageRow[]): Promise<MessageDto[]> {
    const quotedBy = new Map(
      messages.flatMap((m) => {
        const id = isDeleted(m.type, m.metadata) ? null : m.quotedWaId ?? quotedIdOf(m.metadata);
        return id ? [[m.id, id] as const] : [];
      }),
    );
    const originals = quotedBy.size
      ? await this.prisma.message.findMany({
          where: { conversationId: messages[0]!.conversationId, waMessageId: { in: [...new Set(quotedBy.values())] } },
          include: SENDER,
        })
      : [];
    return messages.map((m) => {
      const id = quotedBy.get(m.id);
      return { ...this.plainDto(m), quote: id ? { message: this.quoted(originals.find((o) => o.waMessageId === id)) } : null };
    });
  }

  private quoted(m: MessageRow | undefined): QuotedMessageDto | null {
    if (!m || isDeleted(m.type, m.metadata)) return null;
    const { id, direction, type, text, label, mediaUrl, sentByUserId, senderName, automatic, createdAt } = this.plainDto(m);
    return { id, direction, type, text, label, mediaUrl, sentByUserId, senderName, automatic, createdAt };
  }

  private plainDto(m: MessageRow): MessageDto {
    const interrupted = isInterrupted(m);
    const deleted = isDeleted(m.type, m.metadata);
    // Before buttons were read, a tap was stored without its text.
    const tapped = m.type === MessageType.SYSTEM ? tappedText(m.metadata) : null;
    return {
      id: m.id,
      conversationId: m.conversationId,
      direction: m.direction,
      type: m.type,
      text: tapped ?? readableText(m.type, m.text),
      label: tapped ? null : messageLabel(m.type, m.metadata),
      deleted,
      location: m.type === MessageType.LOCATION ? locationOf(m.metadata) : null,
      contacts: m.type === MessageType.SYSTEM ? contactsOf(m.metadata, m.text) : [],
      customerReaction: deleted ? null : m.customerReaction,
      ownReaction: deleted ? null : m.ownReaction,
      ownReactionBy: deleted ? null : reactionBy(m),
      mediaUrl: this.mediaUrls.toClientUrl(m.id, m.mediaUrl),
      fileName: m.fileName,
      status: interrupted ? MessageStatus.FAILED : m.status,
      errorMessage: interrupted ? OUTCOME_UNKNOWN : m.errorMessage,
      unconfirmed: isUnconfirmed(m),
      asksForNumber: m.asksForNumber || undefined,
      approved: m.approvedMessageId
        ? { id: m.approvedMessageId, values: (m.approvedValues ?? {}) as Record<string, string>, isAdvertising: m.approvedCategory === ApprovedCategory.MARKETING }
        : undefined,
      canRetry: m.canRetry && !m.isAutomatic,
      clientId: m.clientId,
      sentByUserId: m.sentByUserId,
      senderName: m.sentBy?.name ?? null,
      automatic: automaticKind(m),
      editedAt: m.editedAt,
      createdAt: m.createdAt,
    };
  }
}

/** Connecting takes a few minutes, also after a first try that failed. */
const CONNECTING_MS = 60 * 60_000;

/**
 * Until when people can answer from here, or why not: on every official number for 24 hours after the customer
 * wrote. Null for QR numbers, which have no such limit. For a number that is also on a phone, the customer must
 * have written since it was connected. Older chats came with the import, and can be answered on the phone.
 */
function replyLimit({ customerWroteAt, replyRefusedAt, whatsappNumber: number }: ConversationRow): {
  limit: Date | null;
  block: ReplyBlock | null;
} {
  if (number.provider === WhatsAppProvider.UNOFFICIAL) return { limit: null, block: null };
  const connectedAt = (number.onPhoneApp && number.phoneImport?.startedAt) || new Date(0);
  if (!customerWroteAt || customerWroteAt < connectedAt) {
    const isAgain = !!customerWroteAt || connectedAt.getTime() - number.createdAt.getTime() > CONNECTING_MS;
    return { limit: null, block: isAgain ? 'NOT_SINCE' : 'NOT_YET' };
  }
  const limit = new Date(customerWroteAt.getTime() + REPLY_WINDOW_MS);
  if (limit <= new Date()) return { limit, block: 'TOO_LATE' };
  return { limit, block: replyRefusedAt && replyRefusedAt >= customerWroteAt ? 'REFUSED' : null };
}

function isInterrupted(m: { status: MessageStatus; createdAt: Date }): boolean {
  return m.status === MessageStatus.PENDING && Date.now() - m.createdAt.getTime() > PENDING_LIMIT_MS;
}

/** Shown as failed, but it may have reached the customer. */
function isUnconfirmed(m: { status: MessageStatus; createdAt: Date; errorMessage: string | null }): boolean {
  return (m.status === MessageStatus.FAILED && m.errorMessage === OUTCOME_UNKNOWN) || isInterrupted(m);
}

/**
 * Call before a new message sets a resolved chat back to open: everything before that message was
 * dealt with, so only it and later ones can be waiting for a reply.
 */
async function reopen(
  tx: Prisma.TransactionClient,
  message: Pick<Message, 'conversationId' | 'createdAt'>,
): Promise<void> {
  await tx.conversation.updateMany({
    where: { id: message.conversationId, status: ConversationStatus.RESOLVED },
    data: {
      status: ConversationStatus.OPEN,
      handledUntil: new Date(message.createdAt.getTime() - 1),
    },
  });
}

/**
 * Mark what a phone sent by itself in this time: within seconds after a customer wrote, by WhatsApp's own
 * clock where we have it. Returns those messages, and which were not marked before. Sent from here does not count, also when its writer is gone:
 * that has a `clientId`. Call it in the transaction that changes the chat, once the messages are stored. The
 * lock makes the later of two events, the customer's and the phone's, see the other one.
 */
async function markAutomatic(tx: Prisma.TransactionClient, conversationId: string, from: Date, to: Date): Promise<{ id: string; isNew: boolean }[]> {
  await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;
  const sentAt = (m: 'i' | 'o'): Prisma.Sql => {
    const own = `COALESCE(${m}."metadata"->>'timestamp', ${m}."metadata"->'data'->>'timestamp')`; // of Meta, of QR
    return Prisma.raw(`(CASE WHEN ${own} ~ '^[0-9]{10}$' THEN (${own})::float ELSE EXTRACT(EPOCH FROM ${m}."createdAt") END)`);
  };
  return tx.$queryRaw<{ id: string; isNew: boolean }[]>`
    UPDATE "Message" o SET "isAutomatic" = true
    FROM "Message" before
    WHERE before."id" = o."id" AND o."conversationId" = ${conversationId} AND o."createdAt" BETWEEN ${from}::timestamp AND ${to}::timestamp
      AND o."direction" = 'OUTBOUND' AND o."type" <> 'SYSTEM' AND o."sentByUserId" IS NULL AND o."clientId" IS NULL
      AND EXISTS (
        SELECT 1 FROM "Message" i
        WHERE i."conversationId" = o."conversationId" AND i."direction" = 'INBOUND' AND i."type" <> 'SYSTEM'
          AND i."createdAt" BETWEEN o."createdAt" - interval '2 minutes' AND o."createdAt" + interval '2 minutes'
          AND ${sentAt('o')} - ${sentAt('i')} BETWEEN 0 AND ${AUTOMATIC_SECONDS})
    RETURNING o."id", NOT before."isAutomatic" AS "isNew"`;
}

/**
 * What a phone sent by itself came before the message that caused it, so it looked like an answer and cleared
 * the unread count. Bring back what nobody has answered.
 */
async function recountUnread(tx: Prisma.TransactionClient, conversationId: string): Promise<void> {
  const [reply, conv] = [
    await tx.message.findFirst(lastReply(conversationId)),
    await tx.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { handledUntil: true } }),
  ];
  const answeredAt = new Date(Math.max(reply?.createdAt.getTime() ?? 0, conv.handledUntil?.getTime() ?? 0));
  const unread = await tx.message.count({
    where: {
      conversationId,
      direction: MessageDirection.INBOUND,
      type: { not: MessageType.SYSTEM },
      createdAt: { gt: answeredAt },
    },
  });
  await tx.conversation.updateMany({ where: { id: conversationId, unreadCount: { lt: unread } }, data: { unreadCount: unread } });
}

/**
 * What a phone sent by itself was taken for an answer first, so it can stand in the list. Show the newest message that
 * somebody wrote instead, with its time. When there is no other, it stays.
 */
async function showWhatSomebodyWrote(tx: Prisma.TransactionClient, conversationId: string): Promise<void> {
  if (!(await tx.conversation.count({ where: { id: conversationId, lastMessage: { isAutomatic: true } } }))) return;
  const written = await tx.message.findFirst({
    where: { conversationId, isAutomatic: false },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  if (written) await tx.conversation.update({ where: { id: conversationId }, data: lastMessageData(written) });
}

/**
 * The live event of a message that was copied from the phone first. For the team it is new only now, so
 * only the first such event gets it, and the message then counts as any other. Null when somebody else
 * was first, or its writer deleted it.
 */
async function claimImported(
  db: Prisma.TransactionClient,
  live: {
    conversationId: string;
    waMessageId: string;
    type: MessageType;
    text?: string;
    fileName?: string;
    timestamp: Date;
    metadata?: Prisma.InputJsonValue;
  },
): Promise<{ message: Message; wasMissed: boolean } | null> {
  const { conversationId, waMessageId, type, text, fileName, metadata, timestamp } = live;
  const stored = await db.message.findUnique({
    where: { conversationId_waMessageId: { conversationId, waMessageId } },
  });
  if (!stored?.importedAt || isDeleted(stored.type, stored.metadata)) return null;
  const { count } = await db.message.updateMany({
    where: { id: stored.id, importedAt: { not: null } },
    data: {
      importedAt: null,
      createdAt: timestamp,
      // The import may hold a placeholder. A text that was edited since is newer than this one.
      ...(stored.editedAt ? {} : { type, text: text ?? null, fileName: fileName ?? null, metadata }),
    },
  });
  if (count === 0) return null;
  return {
    message: await db.message.findUniqueOrThrow({ where: { id: stored.id } }),
    wasMissed: await wasMissed(db, conversationId, stored.createdAt),
  };
}

/** Whether the number missed a message of this time, so that an import made it new to the team. */
async function wasMissed(db: Prisma.TransactionClient, conversationId: string, at: Date): Promise<boolean> {
  const { whatsappNumberId } = await db.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { whatsappNumberId: true },
  });
  return isInGap(db, whatsappNumberId, at);
}

export function lastMessageData(m: Message) {
  return {
    lastMessageId: m.id,
    lastMessageAt: m.createdAt,
    lastMessagePreview: previewOf(m.type, m.text, m.metadata),
  };
}

const cleanSearch = (q: string | undefined): string => (q ?? '').replace(/\0/g, '').trim();

/** The text index needs three characters; shorter searches look at names and labels only. */
const searchesText = (q: string | undefined): boolean => cleanSearch(q).length >= 3;

/** Search words with LIKE wildcards escaped. Undefined when there is nothing to search for. */
function likePattern(q: string | undefined): string | undefined {
  const words = cleanSearch(q);
  return words ? words.replace(/[\\%_]/g, '\\$&') : undefined;
}

/** Chats with a customer of this name, username or number. */
export function personFilter(q: string): Prisma.ConversationWhereInput | null {
  const contains = likePattern(q);
  return contains ? { OR: isAbout(q, { contains, mode: 'insensitive' }) } : null;
}

function isAbout(q: string, text: { contains: string; mode: 'insensitive' }): Prisma.ConversationWhereInput[] {
  const isPhone = /^[+\d\s().-]+$/.test(q);
  const digits = q.replace(/\D/g, '');
  const username = likePattern(q.trim().replace(/^@/, ''));
  const tail = tailIn(q);
  return [
    { contact: { OR: [{ name: text }, { profileName: text }, ...(username ? [{ username: { ...text, contains: username } }] : [])] } },
    { phoneBookName: text },
    ...(isPhone && digits.length >= 3 ? [{ contact: { waId: { contains: digits } } }] : []),
    ...(tail ? [{ customerUserId: { endsWith: tail, mode: 'insensitive' as const }, contact: NAMELESS }] : []),
  ];
}

function searchFilter(
  organizationId: string,
  q: string | undefined,
): Prisma.ConversationWhereInput | null {
  const contains = likePattern(q);
  if (!contains) return null;
  const text = { contains, mode: 'insensitive' } as const;
  return {
    OR: [
      ...isAbout(q!, text),
      { labels: { some: { label: { name: text } } } },
      ...(searchesText(q)
        ? [
            // Without what numbers say by themselves: every chat of an evening has the same words.
            { messages: { some: { organizationId, type: { not: MessageType.SYSTEM }, isAutomatic: false, text } } },
            { notes: { some: { text } } },
          ]
        : []),
    ],
  };
}
