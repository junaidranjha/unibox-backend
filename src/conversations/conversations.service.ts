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
  Prisma,
  Role,
  type Contact,
  type Conversation,
  type ConversationAssignment,
  type Message,
  type User,
} from '@prisma/client';
import { MediaUrlService } from 'src/media/media-url.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { PaginatedResult } from 'src/common/dto/pagination.dto';
import { canViewConversation, visibleConversationsWhere } from './conversation-visibility';
import type {
  ConversationDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  MessageDto,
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
        include: {
          contact: true,
          assignment: { include: { user: true } },
        },
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);
    return {
      data: rows.map((c) => this.toDto(c, c.contact, c.assignment)),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.limit)),
      },
    };
  }

  async get(user: AuthenticatedUser, id: string): Promise<ConversationDto> {
    const conv = await this.loadAccessible(user, id);
    return this.toDto(conv, conv.contact, conv.assignment);
  }

  async listMessages(
    user: AuthenticatedUser,
    conversationId: string,
    query: ListMessagesQueryDto,
  ): Promise<MessageDto[]> {
    await this.loadAccessible(user, conversationId);

    const cursor = query.before
      ? await this.prisma.message.findUnique({
          where: { id: query.before },
          select: { createdAt: true, id: true },
        })
      : null;

    const messages = await this.prisma.message.findMany({
      where: {
        conversationId,
        organizationId: user.organizationId,
        ...(cursor ? { createdAt: { lt: cursor.createdAt } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });

    return messages.reverse().map((m) => this.messageToDto(m));
  }

  async markRead(user: AuthenticatedUser, conversationId: string): Promise<void> {
    await this.loadAccessible(user, conversationId);
    const { count } = await this.prisma.conversation.updateMany({
      where: { id: conversationId, unreadCount: { gt: 0 } },
      data: { unreadCount: 0 },
    });
    if (count > 0) await this.emitUpdated(conversationId);
  }

  async updateStatus(
    user: AuthenticatedUser,
    conversationId: string,
    status: ConversationStatus,
  ): Promise<ConversationDto> {
    await this.loadAccessible(user, conversationId);
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { status },
    });
    return this.emitUpdated(conversationId);
  }

  /** Tell everyone who can see the conversation about its current state, and return that state. */
  private async emitUpdated(conversationId: string): Promise<ConversationDto> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    if (!conv) throw new NotFoundException();
    const dto = this.toDto(conv, conv.contact, conv.assignment);
    this.realtime.emitConversationUpdated(conv.organizationId, conv.whatsappNumberId, dto);
    return dto;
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

  async loadAccessible(
    user: AuthenticatedUser,
    id: string,
  ): Promise<Conversation & { contact: Contact; assignment: (ConversationAssignment & { user: User }) | null }> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id },
      include: { contact: true, assignment: { include: { user: true } } },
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
        break;
      default:
        break;
    }
    return base;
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
    if (inserted) return { conversation: inserted, contact, created: true };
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
   * across workers; only that one touches the unread count, status and preview.
   */
  async recordInboundMessage(params: {
    conversationId: string;
    organizationId: string;
    waMessageId: string;
    type: MessageType;
    text?: string;
    mediaUrl?: string;
    metadata?: Prisma.InputJsonValue;
  }): Promise<{ message: Message; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const [message] = await tx.message.createManyAndReturn({
        data: [
          {
            organizationId: params.organizationId,
            conversationId: params.conversationId,
            direction: MessageDirection.INBOUND,
            type: params.type,
            text: params.text,
            mediaUrl: params.mediaUrl,
            status: MessageStatus.DELIVERED,
            waMessageId: params.waMessageId,
            metadata: params.metadata,
          },
        ],
        skipDuplicates: true,
      });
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
      await tx.conversation.update({
        where: { id: params.conversationId },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: previewOf(params.type, params.text),
          unreadCount: { increment: 1 },
          status: ConversationStatus.OPEN,
        },
      });
      return { message, created: true };
    });
  }

  /**
   * Record a historical message pulled from a gateway's stored history (idempotent on
   * waMessageId within the conversation).
   * Handles both directions and preserves the original timestamp. Does not touch unreadCount —
   * backfilled history should not inflate the unread badge. Returns null if the row already existed.
   */
  async recordHistoricalMessage(params: {
    conversationId: string;
    organizationId: string;
    waMessageId: string;
    direction: MessageDirection;
    type: MessageType;
    text?: string;
    mediaUrl?: string;
    timestamp: Date;
    metadata?: Prisma.InputJsonValue;
  }): Promise<Message | null> {
    return this.prisma.$transaction(async (tx) => {
      const [message] = await tx.message.createManyAndReturn({
        data: [
          {
            organizationId: params.organizationId,
            conversationId: params.conversationId,
            direction: params.direction,
            type: params.type,
            text: params.text,
            mediaUrl: params.mediaUrl,
            status:
              params.direction === MessageDirection.OUTBOUND
                ? MessageStatus.SENT
                : MessageStatus.DELIVERED,
            waMessageId: params.waMessageId,
            metadata: params.metadata,
            createdAt: params.timestamp,
          },
        ],
        skipDuplicates: true,
      });
      if (!message) {
        // Already imported — but backfill media onto it if a prior run stored it without one.
        if (params.mediaUrl) {
          await tx.message.updateMany({
            where: {
              conversationId: params.conversationId,
              waMessageId: params.waMessageId,
              mediaUrl: null,
            },
            data: { mediaUrl: params.mediaUrl },
          });
        }
        return null;
      }
      // Advance the conversation's last-message pointer only when this historical row is newer.
      await tx.conversation.updateMany({
        where: {
          id: params.conversationId,
          OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: params.timestamp } }],
        },
        data: {
          lastMessageAt: params.timestamp,
          lastMessagePreview: previewOf(params.type, params.text),
        },
      });
      return message;
    });
  }

  async recordOutboundPlaceholder(params: {
    conversationId: string;
    organizationId: string;
    sentByUserId: string;
    text: string;
  }): Promise<Message> {
    return this.prisma.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
          organizationId: params.organizationId,
          conversationId: params.conversationId,
          direction: MessageDirection.OUTBOUND,
          type: MessageType.TEXT,
          text: params.text,
          status: MessageStatus.PENDING,
          sentByUserId: params.sentByUserId,
        },
      });
      await tx.conversation.update({
        where: { id: params.conversationId },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: previewOf(MessageType.TEXT, params.text),
          unreadCount: 0,
          status: ConversationStatus.OPEN,
        },
      });
      return message;
    });
  }

  async markMessageSent(messageId: string, waMessageId: string): Promise<Message> {
    return this.prisma.message.update({
      where: { id: messageId },
      data: { status: MessageStatus.SENT, waMessageId },
    });
  }

  async markMessageFailed(messageId: string, error: string): Promise<Message> {
    return this.prisma.message.update({
      where: { id: messageId },
      data: { status: MessageStatus.FAILED, errorMessage: error.slice(0, 500) },
    });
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
  ): Promise<Message | null> {
    const replaceable = { status: { in: REPLACEABLE_STATUSES[status] } };
    const target = await this.prisma.message.findFirst({
      where: { waMessageId, conversation: { whatsappNumberId }, ...replaceable },
      select: { id: true },
    });
    if (!target) return null;
    // Re-check the status in the write itself, in case another worker changed it since the read.
    const { count } = await this.prisma.message.updateMany({
      where: { id: target.id, ...replaceable },
      data: { status },
    });
    if (count === 0) return null;
    return this.prisma.message.findUnique({ where: { id: target.id } });
  }

  // ---------- mapping ----------

  toDto(
    conv: Conversation,
    contact: Contact,
    assignment: (ConversationAssignment & { user: User }) | null,
  ): ConversationDto {
    return {
      id: conv.id,
      whatsappNumberId: conv.whatsappNumberId,
      status: conv.status,
      lastMessageAt: conv.lastMessageAt,
      lastMessagePreview: conv.lastMessagePreview,
      unreadCount: conv.unreadCount,
      contact: {
        id: contact.id,
        waId: contact.waId,
        name: contact.name,
        profileName: contact.profileName,
      },
      assignment: assignment
        ? {
            userId: assignment.userId,
            userName: assignment.user.name,
            assignedAt: assignment.assignedAt,
          }
        : null,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    };
  }

  messageToDto(m: Message): MessageDto {
    return {
      id: m.id,
      conversationId: m.conversationId,
      direction: m.direction,
      type: m.type,
      text: m.text,
      mediaUrl: this.mediaUrls.toClientUrl(m.id, m.mediaUrl),
      status: m.status,
      errorMessage: m.errorMessage,
      sentByUserId: m.sentByUserId,
      createdAt: m.createdAt,
    };
  }
}

function previewOf(type: MessageType, text?: string): string {
  if (type === MessageType.TEXT && text) return text.slice(0, 160);
  return `[${type.toLowerCase()}]`;
}

export { previewOf };
