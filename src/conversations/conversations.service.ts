import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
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
import { MediaUrlService } from 'src/media/media-url.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { OUTCOME_UNKNOWN } from 'src/whatsapp/send-error';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { PaginatedResult } from 'src/common/dto/pagination.dto';
import { copyHeldNames } from './held-names';
import { isInGap, missingFrom, type Missed } from 'src/whatsapp-numbers/number-outages';
import type { HistoricalMessage } from './imported-chats.service';
import { contactsOf, isMetaNotice, locationOf, tappedText } from './message-content';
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
import { clearMark, LOOKS_UNREAD, markOwner, UNREAD_MARK } from './unread-mark';
import type {
  ChatGapDto,
  ConversationCountsDto,
  ConversationDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  MessageDto,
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

const SENDER = { sentBy: { select: { name: true } } } satisfies Prisma.MessageInclude;
/** `emoji` is null when it was taken back. */
interface Reaction {
  from: 'customer' | 'own';
  emoji: string | null;
  at: Date;
}
type MessageRow = Message & { sentBy?: { name: string } | null };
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
export const IMPORT_TX = { maxWait: 10_000, timeout: 60_000 } as const;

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
    select: { createdAt: true },
  }) satisfies Prisma.MessageFindFirstArgs;

const CONVERSATION_INCLUDE = {
  contact: true,
  assignment: {
    include: { user: { select: { name: true } }, assignedBy: { select: { name: true } } },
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
      ...SENDER,
    },
  },
  unreadMark: UNREAD_MARK,
  labels: { include: { label: true }, orderBy: { label: { name: 'asc' } } },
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

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaUrls: MediaUrlService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---------- queries ----------

  async list(
    user: AuthenticatedUser,
    query: ListConversationsQueryDto,
  ): Promise<PaginatedResult<ConversationDto>> {
    const where = this.buildListFilter(user, query);
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where,
        include: CONVERSATION_INCLUDE,
        orderBy:
          query.scope === 'needs-reply'
            ? [{ waitingSince: 'asc' }, { id: 'asc' }]
            : [
                // A chat somebody gave you may be old, and must not wait unseen below the others.
                ...(query.scope === 'mine' ? [{ assignment: { isNew: 'desc' as const } }] : []),
                { lastMessageAt: { sort: 'desc', nulls: 'last' } },
                { id: 'desc' },
              ],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);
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

  async get(user: AuthenticatedUser, id: string): Promise<ConversationDto> {
    return this.toDto(await this.loadAccessible(user, id));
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
    const visible = visibleConversationsWhere(user);
    const given: Prisma.ConversationWhereInput = {
      assignment: { userId: user.userId, isNew: true },
    };
    const [unread, needsReply, givenToYou, givenAndRead, mentions] = await Promise.all([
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
    ]);
    const unreadChats = unread.reduce((sum, n) => sum + n._count._all, 0);
    return {
      unreadByNumber: Object.fromEntries(unread.map((n) => [n.whatsappNumberId, n._count._all])),
      unread: unreadChats,
      needsReply,
      givenByNumber: Object.fromEntries(givenToYou.map((n) => [n.whatsappNumberId, n._count._all])),
      attention: unreadChats + givenAndRead,
      mentions: mentions.map((m) => m.conversationId),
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

    const messages = await this.prisma.message.findMany({
      where: {
        conversationId,
        organizationId: user.organizationId,
        // Imported messages often share a second, so the id breaks ties.
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      include: SENDER,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
    });

    return messages.reverse().map((m) => this.messageToDto(m));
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
   * mentions, a chat they were given and their own mark. A colleague's mark stays.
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
    if (count + seen + unmarked > 0) await this.publish(conversationId);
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
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { status } });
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
        const from = Math.max(reply?.createdAt.getTime() ?? 0, conv.handledUntil?.getTime() ?? 0);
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
    return search ? { AND: [base, search] } : base;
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
    waId: string;
    profileName?: string;
  }): Promise<{ conversation: Conversation; contact: Contact; created: boolean }> {
    const contact = await this.prisma.contact.upsert({
      where: { organizationId_waId: { organizationId: params.organizationId, waId: params.waId } },
      create: {
        organizationId: params.organizationId,
        waId: params.waId,
        profileName: params.profileName,
      },
      update: { profileName: params.profileName ?? undefined },
    });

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
      if (marked.some((m) => m.isNew)) await recountUnread(tx, message.conversationId);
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
              SELECT MAX(r."createdAt") FROM "Message" r
              WHERE r."conversationId" = c."id" AND r."direction" = 'OUTBOUND' AND r."type" <> 'SYSTEM' AND NOT r."isAutomatic"
                AND r."status" IN ('SENT', 'DELIVERED', 'READ')), '-infinity')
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
    return this.prisma.message.findUnique({ where: { id: stored.id }, include: SENDER });
  }

  private async rewrite(id: string, data: Prisma.MessageUncheckedUpdateInput): Promise<MessageRow> {
    const message = await this.prisma.message.update({ where: { id }, data, include: SENDER });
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
      await tx.conversation.updateMany({
        where: { id: conversationId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: createdAt } }] },
        // Whoever answered on the phone has read the chat. A phone that greets by itself has not.
        data: { ...lastMessageData(message), ...(isAutomatic ? {} : { unreadCount: 0 }) },
      });
      if (!isAutomatic) await clearMark(tx, conversationId, createdAt);
    });
    await this.refreshWaiting(conversationId);
    return { message, created: true };
  }

  /**
   * Store an outgoing message before it is sent. With a `clientId` seen before in this conversation
   * it returns that message instead, so a repeated request does not send twice.
   */
  async recordOutboundPlaceholder(params: {
    conversationId: string;
    organizationId: string;
    sentByUserId: string;
    type?: MessageType;
    text?: string;
    mediaUrl?: string;
    fileName?: string;
    clientId?: string;
  }): Promise<{ message: MessageRow; created: boolean }> {
    const { conversationId, clientId } = params;
    const type = params.type ?? MessageType.TEXT;
    try {
      const message = await this.prisma.$transaction(async (tx) => {
        const created = await tx.message.create({
          data: {
            organizationId: params.organizationId,
            conversationId,
            direction: MessageDirection.OUTBOUND,
            type,
            text: params.text || null,
            mediaUrl: params.mediaUrl,
            fileName: params.fileName,
            clientId,
            status: MessageStatus.PENDING,
            sentByUserId: params.sentByUserId,
          },
          include: SENDER,
        });
        await reopen(tx, created);
        await tx.conversation.update({
          where: { id: conversationId },
          data: {
            ...lastMessageData(created),
            unreadCount: 0,
            status: ConversationStatus.OPEN,
          },
        });
        return created;
      });
      return { message, created: true };
    } catch (err) {
      if (!clientId || !isUniqueViolation(err)) throw err;
      const message = await this.prisma.message.findUniqueOrThrow({
        where: { conversationId_clientId: { conversationId, clientId } },
        include: SENDER,
      });
      return { message, created: false };
    }
  }

  /**
   * Take a failed message for another attempt. Only one caller can win, and only while the provider
   * is known to have refused it. Returns null otherwise.
   */
  async claimForRetry(conversationId: string, messageId: string): Promise<MessageRow | null> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.message.updateMany({
        where: {
          id: messageId,
          conversationId,
          direction: MessageDirection.OUTBOUND,
          status: MessageStatus.FAILED,
          canRetry: true,
        },
        // It is sent now, so it belongs after anything the customer wrote in between.
        data: {
          status: MessageStatus.PENDING,
          canRetry: false,
          errorMessage: null,
          waMessageId: null,
          createdAt: new Date(),
        },
      });
      if (count === 0) return null;
      const message = await tx.message.findUniqueOrThrow({
        where: { id: messageId },
        include: SENDER,
      });
      await tx.conversation.update({ where: { id: conversationId }, data: lastMessageData(message) });
      return message;
    });
  }

  async markMessageSent(messageId: string, waMessageId: string): Promise<MessageRow> {
    const accepted = { errorMessage: null, canRetry: false };
    let message: MessageRow;
    try {
      message = await this.prisma.message.update({
        where: { id: messageId },
        data: { ...accepted, waMessageId },
        include: SENDER,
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
    await clearMark(this.prisma, message.conversationId, message.createdAt);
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
        include: SENDER,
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
    failure: { reason: string; canRetry: boolean },
  ): Promise<MessageRow> {
    await this.prisma.message.updateMany({
      // An event may have confirmed the message while we were still waiting for an answer.
      where: { id: messageId, status: MessageStatus.PENDING },
      data: {
        status: MessageStatus.FAILED,
        errorMessage: failure.reason.slice(0, 500),
        canRetry: failure.canRetry,
      },
    });
    const message = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
      include: SENDER,
    });
    await this.refreshWaiting(message.conversationId);
    return message;
  }

  /** Add the downloaded file of a photo, voice note or document that arrived earlier. */
  async attachMedia(messageId: string, mediaUrl: string): Promise<MessageRow | null> {
    const { count } = await this.prisma.message.updateMany({
      where: { id: messageId, mediaUrl: null, type: { not: MessageType.SYSTEM } }, // not once deleted
      data: { mediaUrl },
    });
    if (count === 0) return null;
    return this.prisma.message.findUnique({ where: { id: messageId }, include: SENDER });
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
    failure?: { reason: string; canRetry: boolean },
  ): Promise<MessageRow | null> {
    const replaceable = { status: { in: REPLACEABLE_STATUSES[status] } };
    const target = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId }, ...replaceable },
      select: { id: true, status: true },
    });
    if (!target) return null;
    // Re-check the status in the write itself, in case another worker changed it since the read.
    const { count } = await this.prisma.message.updateMany({
      where: { id: target.id, ...replaceable },
      data: {
        status,
        errorMessage: failure?.reason ?? null,
        canRetry: failure?.canRetry ?? false,
      },
    });
    if (count === 0) return null;
    const message = await this.prisma.message.findUnique({
      where: { id: target.id },
      include: SENDER,
    });
    // A late failure means the customer is still waiting; a receipt after a failure means they are not.
    if (message && [status, target.status].includes(MessageStatus.FAILED)) {
      await this.refreshWaiting(message.conversationId);
      await this.publish(message.conversationId);
    }
    return message;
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
    const marker = markOwner(conv);
    return {
      id: conv.id,
      whatsappNumberId: conv.whatsappNumberId,
      status: conv.status,
      lastMessageAt: conv.lastMessageAt,
      lastMessagePreview: conv.lastMessagePreview,
      lastMessage: last
        ? {
            id: last.id,
            direction: last.direction,
            status: isInterrupted(last) ? MessageStatus.FAILED : last.status,
            unconfirmed: isUnconfirmed(last),
            sentByUserId: last.sentByUserId,
            senderName: last.sentBy?.name ?? null,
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
      contact: {
        id: contact.id,
        waId: contact.waId,
        name: contact.name,
        phoneBookName: conv.phoneBookName,
        profileName: contact.profileName,
      },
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
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    };
  }

  messageToDto(m: MessageRow): MessageDto {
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
      mediaUrl: this.mediaUrls.toClientUrl(m.id, m.mediaUrl),
      fileName: m.fileName,
      status: interrupted ? MessageStatus.FAILED : m.status,
      errorMessage: interrupted ? OUTCOME_UNKNOWN : m.errorMessage,
      unconfirmed: isUnconfirmed(m),
      canRetry: m.canRetry,
      clientId: m.clientId,
      sentByUserId: m.sentByUserId,
      senderName: m.sentBy?.name ?? null,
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

function searchFilter(
  organizationId: string,
  q: string | undefined,
): Prisma.ConversationWhereInput | null {
  const contains = likePattern(q);
  if (!contains) return null;
  const text = { contains, mode: 'insensitive' } as const;
  const isPhone = /^[+\d\s().-]+$/.test(q!);
  const digits = q!.replace(/\D/g, '');
  return {
    OR: [
      { contact: { OR: [{ name: text }, { profileName: text }] } },
      { phoneBookName: text },
      ...(isPhone && digits.length >= 3 ? [{ contact: { waId: { contains: digits } } }] : []),
      { labels: { some: { label: { name: text } } } },
      ...(searchesText(q)
        ? [
            { messages: { some: { organizationId, type: { not: MessageType.SYSTEM }, text } } },
            { notes: { some: { text } } },
          ]
        : []),
    ],
  };
}
