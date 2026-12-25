import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Subscription } from 'rxjs';
import { Server, Socket } from 'socket.io';
import type { Env } from 'src/config/env.schema';
import type { JwtAccessPayload } from 'src/auth/strategies/jwt.strategy';
import {
  SessionEventsService,
  type SessionRevocation,
} from 'src/common/session-events/session-events.service';
import { canViewConversation } from 'src/conversations/conversation-visibility';
import type { ConversationDto, MessageDto } from 'src/conversations/dto/conversation.dto';
import { PrismaService } from 'src/prisma/prisma.service';

export const SOCKET_EVENTS = {
  MESSAGE_CREATED: 'message.created',
  MESSAGE_UPDATED: 'message.updated',
  CONVERSATION_UPDATED: 'conversation.updated',
  CONVERSATION_CREATED: 'conversation.created',
  CONVERSATION_HIDDEN: 'conversation.hidden',
} as const;

interface MessagePayload {
  conversationId: string;
  message: MessageDto;
}

/** Longest delay setTimeout supports; a larger value would fire immediately. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// CORS is set by CorsIoAdapter in main.ts, because CORS_ORIGINS is not loaded when this runs.
@WebSocketGateway({ namespace: '/' })
export class RealtimeGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy
{
  @WebSocketServer() private server!: Server;
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  /** Last pending delivery per conversation, so events keep their order despite async lookups. */
  private readonly deliveries = new Map<string, Promise<void>>();
  private revocations?: Subscription;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly sessionEvents: SessionEventsService,
  ) {}

  onModuleInit(): void {
    this.revocations = this.sessionEvents.revoked$.subscribe((r) => this.disconnectRevoked(r));
  }

  onModuleDestroy(): void {
    this.revocations?.unsubscribe();
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
  }

  async handleConnection(client: Socket): Promise<void> {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '') as string | undefined);
    if (!token) {
      client.disconnect(true);
      return;
    }
    try {
      const payload = await this.jwt.verifyAsync<JwtAccessPayload & { exp?: number }>(token, {
        secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      });
      if (!payload.exp) throw new Error('Token has no expiry');
      client.data.user = payload;
      // Join before the membership lookup so a revocation during it still finds this socket.
      // Rooms alone grant nothing: recipients are chosen from the database at emit time.
      await client.join([userRoom(payload.sub), memberRoom(payload.org, payload.sub)]);

      const membership = await this.prisma.membership.findUnique({
        where: { id: payload.mid },
        select: { userId: true, organizationId: true },
      });
      if (membership?.userId !== payload.sub || membership.organizationId !== payload.org) {
        throw new Error('Membership no longer exists');
      }
      if (!client.connected) return;
      this.disconnectAtExpiry(client, payload.exp * 1000);
      this.logger.debug(`socket connected user=${payload.sub} org=${payload.org}`);
    } catch (err) {
      this.logger.debug(`socket rejected ${client.id}: ${(err as Error).message}`);
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    clearTimeout(this.expiryTimers.get(client.id));
    this.expiryTimers.delete(client.id);
    this.logger.debug(`socket disconnected ${client.id}`);
  }

  emitMessageCreated(organizationId: string, _numberId: string, payload: MessagePayload): void {
    this.deliver(organizationId, payload.conversationId, SOCKET_EVENTS.MESSAGE_CREATED, payload);
  }

  emitMessageUpdated(organizationId: string, _numberId: string, payload: MessagePayload): void {
    this.deliver(organizationId, payload.conversationId, SOCKET_EVENTS.MESSAGE_UPDATED, payload);
  }

  /** Members who cannot see the conversation get `conversation.hidden`, so their UI drops it. */
  emitConversationUpdated(
    organizationId: string,
    _numberId: string,
    conversation: ConversationDto,
  ): void {
    this.deliver(
      organizationId,
      conversation.id,
      SOCKET_EVENTS.CONVERSATION_UPDATED,
      conversation,
    );
  }

  emitConversationCreated(organizationId: string, conversation: ConversationDto): void {
    this.deliver(
      organizationId,
      conversation.id,
      SOCKET_EVENTS.CONVERSATION_CREATED,
      conversation,
    );
  }

  // ---------- delivery ----------

  /** Queue an event behind earlier ones for the same conversation. Never throws or rejects. */
  private deliver(
    organizationId: string,
    conversationId: string,
    event: string,
    payload: unknown,
  ): void {
    const previous = this.deliveries.get(conversationId) ?? Promise.resolve();
    const current = previous
      .then(() => this.send(organizationId, conversationId, event, payload))
      .catch((err) =>
        // Drop the event: sending it without knowing who may see it would leak the chat.
        this.logger.error(
          `Dropped ${event} for conversation ${conversationId}: ${(err as Error).message}`,
        ),
      )
      .finally(() => {
        if (this.deliveries.get(conversationId) === current) {
          this.deliveries.delete(conversationId);
        }
      });
    this.deliveries.set(conversationId, current);
  }

  private async send(
    organizationId: string,
    conversationId: string,
    event: string,
    payload: unknown,
  ): Promise<void> {
    const { allowed, others } = await this.resolveRecipients(organizationId, conversationId);
    this.emitToMembers(organizationId, allowed, event, payload);
    if (event === SOCKET_EVENTS.CONVERSATION_UPDATED) {
      this.emitToMembers(organizationId, others, SOCKET_EVENTS.CONVERSATION_HIDDEN, {
        conversationId,
      });
    }
  }

  /** Split the org's current members into those who may see the conversation and the rest. */
  private async resolveRecipients(
    organizationId: string,
    conversationId: string,
  ): Promise<{ allowed: string[]; others: string[] }> {
    const [conv, members] = await Promise.all([
      this.prisma.conversation.findFirst({
        where: { id: conversationId, organizationId },
        select: {
          assignment: { select: { userId: true } },
          whatsappNumber: {
            select: { assignments: { where: { organizationId }, select: { userId: true } } },
          },
        },
      }),
      this.prisma.membership.findMany({
        where: { organizationId },
        select: { userId: true, role: true },
      }),
    ]);
    const allowed: string[] = [];
    const others: string[] = [];
    if (!conv) return { allowed, others };

    const staff = new Set(conv.whatsappNumber.assignments.map((a) => a.userId));
    for (const member of members) {
      const visible = canViewConversation(member, {
        assigneeId: conv.assignment?.userId ?? null,
        isNumberStaff: staff.has(member.userId),
      });
      (visible ? allowed : others).push(member.userId);
    }
    return { allowed, others };
  }

  private emitToMembers(
    organizationId: string,
    userIds: string[],
    event: string,
    payload: unknown,
  ): void {
    // Socket.IO treats an empty room list as "everyone".
    if (userIds.length === 0) return;
    this.server.to(userIds.map((id) => memberRoom(organizationId, id))).emit(event, payload);
  }

  // ---------- session end ----------

  private disconnectAtExpiry(client: Socket, expiresAt: number): void {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      client.disconnect(true);
      return;
    }
    const timer = setTimeout(
      () => this.disconnectAtExpiry(client, expiresAt),
      Math.min(remaining, MAX_TIMEOUT_MS),
    );
    timer.unref();
    this.expiryTimers.set(client.id, timer);
  }

  private disconnectRevoked({ userId, organizationId }: SessionRevocation): void {
    try {
      const room = organizationId ? memberRoom(organizationId, userId) : userRoom(userId);
      this.server.in(room).disconnectSockets(true);
    } catch (err) {
      // An error thrown in an rxjs subscriber would crash the process.
      this.logger.error(`Could not disconnect user ${userId}: ${(err as Error).message}`);
    }
  }
}

const userRoom = (userId: string): string => `user:${userId}`;
/** Per org and user, because one user can hold sessions in several orgs. */
const memberRoom = (orgId: string, userId: string): string => `member:${orgId}:${userId}`;
