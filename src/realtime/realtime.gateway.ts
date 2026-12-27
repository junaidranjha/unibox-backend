import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Subscription } from 'rxjs';
import { Server, Socket } from 'socket.io';
import type { LiveAlertDto } from 'src/alerts/dto/live-alert.dto';
import type { Env } from 'src/config/env.schema';
import { isFromOldPassword, type JwtAccessPayload } from 'src/auth/strategies/jwt.strategy';
import type { ApprovedNewsDto } from 'src/approved-messages/approved-message.dto';
import {
  SessionEventsService,
  type SessionRevocation,
} from 'src/common/session-events/session-events.service';
import {
  findConversationViewers,
  findNumberViewers,
  type Viewer,
} from 'src/conversations/conversation-viewers';
import type {
  ConversationDto,
  MessageDto,
  NoteDto,
} from 'src/conversations/dto/conversation.dto';
import { PrismaService } from 'src/prisma/prisma.service';

export const SOCKET_EVENTS = {
  MESSAGE_CREATED: 'message.created',
  MESSAGE_UPDATED: 'message.updated',
  CONVERSATION_UPDATED: 'conversation.updated',
  CONVERSATION_CREATED: 'conversation.created',
  CONVERSATION_HIDDEN: 'conversation.hidden',
  CONVERSATION_JOINED: 'conversation.joined',
  CONVERSATION_ASSIGNED: 'conversation.assigned',
  CONVERSATION_TYPING: 'conversation.typing',
  NOTE_CREATED: 'note.created',
  NUMBER_UPDATED: 'number.updated',
  NUMBER_ASKED: 'number.asked',
  APPROVED_UPDATED: 'approved.updated',
  ALERT: 'alert',
  WORKSPACE_DELETED: 'workspace.deleted',
} as const;

interface MessagePayload {
  conversationId: string;
  message: MessageDto;
  /** WhatsApp refused this person's reaction after it had taken it. */
  refusedReactionOf?: string;
}

/** Longest delay setTimeout supports; a larger value would fire immediately. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Ignore "is replying" signals that one socket sends faster than this. */
const TYPING_INTERVAL_MS = 1_000;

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
        select: {
          userId: true,
          organizationId: true,
          user: { select: { passwordChangedAt: true } },
        },
      });
      if (membership?.userId !== payload.sub || membership.organizationId !== payload.org) {
        throw new Error('Membership no longer exists');
      }
      if (isFromOldPassword(payload, membership.user)) throw new Error('Password was changed');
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

  /**
   * Two chats of one customer became one. Tell those who saw the one that is gone. Where it went is only for
   * those who may see that chat; the others hear that it is gone.
   */
  emitChatsJoined(organizationId: string, { kept, gone, viewers }: { kept: string; gone: string; viewers: string[] }): void {
    this.enqueue(gone, SOCKET_EVENTS.CONVERSATION_JOINED, async () => {
      const { allowed } = await findConversationViewers(this.prisma, organizationId, kept);
      const mayFollow = new Set(allowed.map((v) => v.userId));
      const tell = (userIds: string[], into: string | null): void =>
        this.emitToMembers(organizationId, userIds, SOCKET_EVENTS.CONVERSATION_JOINED, { conversationId: gone, into });
      tell(viewers.filter((id) => mayFollow.has(id)), kept);
      tell(viewers.filter((id) => !mayFollow.has(id)), null);
    });
  }

  /** Tell one person that a teammate gave them this chat. Sent only if they can see it by then. */
  emitConversationAssigned(
    organizationId: string,
    userId: string,
    payload: { conversation: ConversationDto; assignedByName: string },
  ): void {
    this.deliver(
      organizationId,
      payload.conversation.id,
      SOCKET_EVENTS.CONVERSATION_ASSIGNED,
      payload,
      userId,
    );
  }

  emitNoteCreated(organizationId: string, note: NoteDto): void {
    this.deliver(organizationId, note.conversationId, SOCKET_EVENTS.NOTE_CREATED, {
      conversationId: note.conversationId,
      note,
    });
  }

  /** Who may see a number now. Ask before a change that takes it away from them. */
  numberViewers(organizationId: string, numberId: string): Promise<string[]> {
    return findNumberViewers(this.prisma, organizationId, numberId);
  }

  /**
   * A number was changed, deleted, or given to other people. Clients refetch what they may see.
   * `earlierViewers` hear it too, so a number they lost disappears. Never throws.
   */
  emitNumberUpdated(organizationId: string, numberId: string, earlierViewers: string[] = []): void {
    this.numberViewers(organizationId, numberId)
      .then((viewers) =>
        this.emitToMembers(
          organizationId,
          [...new Set([...viewers, ...earlierViewers])],
          SOCKET_EVENTS.NUMBER_UPDATED,
          { numberId },
        ),
      )
      .catch((err) =>
        this.logger.error(`Dropped number.updated for ${numberId}: ${(err as Error).message}`),
      );
  }

  /** An agent asks these owners and admins to look at a number that does not work. */
  emitNumberAsked(
    organizationId: string,
    userIds: string[],
    payload: { numberId: string; askedByName: string },
  ): void {
    this.emitToMembers(organizationId, userIds, SOCKET_EVENTS.NUMBER_ASKED, payload);
  }

  /** Approved messages changed, for people who may see one of their numbers. Clients refetch theirs. */
  emitApprovedUpdated(organizationId: string, userIds: string[], news?: ApprovedNewsDto): void {
    this.emitToMembers(organizationId, userIds, SOCKET_EVENTS.APPROVED_UPDATED, news ?? {});
  }

  /** A sound or a pop-up for one person. LiveAlertsService decides who gets one. */
  emitAlert(organizationId: string, userId: string, alert: LiveAlertDto): void {
    this.emitToMembers(organizationId, [userId], SOCKET_EVENTS.ALERT, alert);
  }

  /**
   * A teammate is writing a reply. Passed on only to colleagues who can see the chat, and only if
   * the sender can see it too. The customer is never told.
   */
  @SubscribeMessage(SOCKET_EVENTS.CONVERSATION_TYPING)
  async handleTyping(client: Socket, body: unknown): Promise<void> {
    const user = client.data.user as JwtAccessPayload | undefined;
    const conversationId = (body as { conversationId?: unknown } | null)?.conversationId;
    if (!user || typeof conversationId !== 'string' || conversationId.length > 64) return;
    const now = Date.now();
    if (now - ((client.data.typingAt as number | undefined) ?? 0) < TYPING_INTERVAL_MS) return;
    client.data.typingAt = now;

    try {
      const { allowed } = await findConversationViewers(this.prisma, user.org, conversationId);
      const sender = allowed.find((v) => v.userId === user.sub);
      if (!sender) return;
      this.emitToMembers(
        user.org,
        allowed.filter((v) => v !== sender).map((v) => v.userId),
        SOCKET_EVENTS.CONVERSATION_TYPING,
        { conversationId, userId: sender.userId, userName: sender.name },
      );
    } catch (err) {
      this.logger.warn(`Typing signal dropped: ${(err as Error).message}`);
    }
  }

  // ---------- delivery ----------

  /** Queue an event behind earlier ones for the same conversation. Never throws or rejects. */
  private deliver(
    organizationId: string,
    conversationId: string,
    event: string,
    payload: unknown,
    onlyTo?: string,
  ): void {
    this.enqueue(conversationId, event, () => this.send(organizationId, conversationId, event, payload, onlyTo));
  }

  private enqueue(conversationId: string, event: string, send: () => Promise<void>): void {
    const previous = this.deliveries.get(conversationId) ?? Promise.resolve();
    const current = previous
      .then(send)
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
    onlyTo?: string,
  ): Promise<void> {
    const { allowed, others } = await findConversationViewers(
      this.prisma,
      organizationId,
      conversationId,
    );
    const ids = (viewers: Viewer[]): string[] => viewers.map((v) => v.userId);
    const recipients = ids(allowed).filter((id) => !onlyTo || id === onlyTo);
    this.emitToMembers(organizationId, recipients, event, payload);
    if (event === SOCKET_EVENTS.CONVERSATION_UPDATED) {
      this.emitToMembers(organizationId, ids(others), SOCKET_EVENTS.CONVERSATION_HIDDEN, {
        conversationId,
      });
    }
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

  private disconnectRevoked({ userId, organizationId, workspaceDeleted }: SessionRevocation): void {
    try {
      const room = organizationId ? memberRoom(organizationId, userId) : userRoom(userId);
      // Sent before the connection closes, so it still arrives.
      if (workspaceDeleted) this.server.to(room).emit(SOCKET_EVENTS.WORKSPACE_DELETED, {});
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
