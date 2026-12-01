import {
  BadRequestException,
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
import { PrismaService } from 'src/prisma/prisma.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { PaginatedResult } from 'src/common/dto/pagination.dto';
import type {
  ConversationDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  MessageDto,
} from './dto/conversation.dto';

@Injectable()
export class ConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- queries ----------

  async list(
    user: AuthenticatedUser,
    query: ListConversationsQueryDto,
  ): Promise<PaginatedResult<ConversationDto>> {
    const where = await this.buildListFilter(user, query);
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
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { unreadCount: 0 },
    });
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
    return this.get(user, conversationId);
  }

  // ---------- access-control helpers ----------

  /**
   * Returns true if the given user can access a given conversation.
   * - OWNER/ADMIN: any conversation in the org.
   * - AGENT: conversations assigned to them, OR unassigned conversations whose
   *   WhatsApp number they are assigned to.
   */
  async userCanAccess(
    user: AuthenticatedUser,
    conv: Pick<Conversation, 'organizationId' | 'whatsappNumberId'> & {
      assignment: { userId: string } | null;
    },
  ): Promise<boolean> {
    if (conv.organizationId !== user.organizationId) return false;
    if (user.role === Role.OWNER || user.role === Role.ADMIN) return true;
    if (conv.assignment) return conv.assignment.userId === user.userId;
    const assignment = await this.prisma.numberAssignment.findFirst({
      where: {
        organizationId: user.organizationId,
        whatsappNumberId: conv.whatsappNumberId,
        userId: user.userId,
      },
      select: { id: true },
    });
    return !!assignment;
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

  private async buildListFilter(
    user: AuthenticatedUser,
    query: ListConversationsQueryDto,
  ): Promise<Prisma.ConversationWhereInput> {
    const base: Prisma.ConversationWhereInput = { organizationId: user.organizationId };
    if (query.whatsappNumberId) base.whatsappNumberId = query.whatsappNumberId;
    if (query.status) base.status = query.status;

    if (user.role === Role.AGENT) {
      const numberAssignments = await this.prisma.numberAssignment.findMany({
        where: { organizationId: user.organizationId, userId: user.userId },
        select: { whatsappNumberId: true },
      });
      const numberIds = numberAssignments.map((n) => n.whatsappNumberId);

      base.OR = [
        { assignment: { userId: user.userId } },
        { assignment: null, whatsappNumberId: { in: numberIds } },
      ];
    }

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

    const conversation = await this.prisma.conversation.create({
      data: {
        organizationId: params.organizationId,
        whatsappNumberId: params.whatsappNumberId,
        contactId: contact.id,
        status: ConversationStatus.OPEN,
      },
    });
    return { conversation, contact, created: true };
  }

  async recordInboundMessage(params: {
    conversationId: string;
    organizationId: string;
    waMessageId: string;
    type: MessageType;
    text?: string;
    mediaUrl?: string;
    metadata?: Prisma.InputJsonValue;
  }): Promise<Message> {
    return this.prisma.$transaction(async (tx) => {
      const message = await tx.message.upsert({
        where: { waMessageId: params.waMessageId },
        create: {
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
        update: {},
      });
      await tx.conversation.update({
        where: { id: params.conversationId },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: previewOf(params.type, params.text),
          unreadCount: { increment: 1 },
          status: ConversationStatus.OPEN,
        },
      });
      return message;
    });
  }

  /**
   * Record a historical message pulled from a gateway's stored history (idempotent on waMessageId).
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
    const existing = await this.prisma.message.findUnique({
      where: { waMessageId: params.waMessageId },
      select: { id: true, mediaUrl: true },
    });
    if (existing) {
      // Already imported — but backfill media onto it if a prior run stored it without one.
      if (params.mediaUrl && !existing.mediaUrl) {
        await this.prisma.message.update({
          where: { id: existing.id },
          data: { mediaUrl: params.mediaUrl },
        });
      }
      return null;
    }

    return this.prisma.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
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
      });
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

  async updateMessageStatus(waMessageId: string, status: MessageStatus): Promise<Message | null> {
    try {
      return await this.prisma.message.update({
        where: { waMessageId },
        data: { status },
      });
    } catch {
      return null;
    }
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
      mediaUrl: m.mediaUrl,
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
