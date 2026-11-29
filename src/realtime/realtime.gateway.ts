import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import type { Env } from 'src/config/env.schema';
import type { JwtAccessPayload } from 'src/auth/strategies/jwt.strategy';
import type { ConversationDto, MessageDto } from 'src/conversations/dto/conversation.dto';

export const SOCKET_EVENTS = {
  MESSAGE_CREATED: 'message.created',
  MESSAGE_UPDATED: 'message.updated',
  CONVERSATION_UPDATED: 'conversation.updated',
  CONVERSATION_CREATED: 'conversation.created',
  /** Any lifecycle-visible change on a WhatsAppNumber (sessionStatus flipped, history progress). */
  WHATSAPP_NUMBER_UPDATED: 'whatsappNumber.updated',
  /**
   * Fired as each chat's historical messages finish importing. One event per chat, not per message
   * — the UI drives a progress bar from this, not from the thousands of inbound rows the import
   * creates. Chapter 9 req 7.
   */
  WHATSAPP_NUMBER_HISTORY_PROGRESS: 'whatsappNumber.historyProgress',
} as const;

interface MessagePayload {
  conversationId: string;
  message: MessageDto;
}

/** Payload shape for `whatsappNumber.updated` — kept open-ended so callers add fields freely. */
export interface WhatsAppNumberUpdatedPayload {
  numberId: string;
  sessionStatus?: string;
  sessionStatusDetail?: string | null;
  historyBackfillStatus?: string;
  isActive?: boolean;
}

/** Payload shape for `whatsappNumber.historyProgress` — Chapter 9 req 7. */
export interface HistoryProgressPayload {
  numberId: string;
  chatsDone: number;
  chatsTotal: number | null;
  messagesImported: number;
  status: 'RUNNING' | 'COMPLETE' | 'FAILED' | 'CANCELLED';
  error?: string | null;
}

@WebSocketGateway({
  cors: { origin: true, credentials: true },
  namespace: '/',
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() private server!: Server;
  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '') as string | undefined);
    if (!token) {
      client.disconnect(true);
      return;
    }
    try {
      const payload = await this.jwt.verifyAsync<JwtAccessPayload>(token, {
        secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      });
      client.data.user = payload;
      client.join(orgRoom(payload.org));
      client.join(userRoom(payload.sub));
      this.logger.debug(`socket connected user=${payload.sub} org=${payload.org}`);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug(`socket disconnected ${client.id}`);
  }

  emitMessageCreated(organizationId: string, _numberId: string, payload: MessagePayload): void {
    this.server.to(orgRoom(organizationId)).emit(SOCKET_EVENTS.MESSAGE_CREATED, payload);
  }

  emitMessageUpdated(organizationId: string, _numberId: string, payload: MessagePayload): void {
    this.server.to(orgRoom(organizationId)).emit(SOCKET_EVENTS.MESSAGE_UPDATED, payload);
  }

  emitConversationUpdated(
    organizationId: string,
    _numberId: string,
    conversation: ConversationDto,
  ): void {
    this.server.to(orgRoom(organizationId)).emit(SOCKET_EVENTS.CONVERSATION_UPDATED, conversation);
  }

  emitConversationCreated(organizationId: string, conversation: ConversationDto): void {
    this.server.to(orgRoom(organizationId)).emit(SOCKET_EVENTS.CONVERSATION_CREATED, conversation);
  }

  /**
   * Any state change on a number that the FE needs to react to immediately: session went
   * DISCONNECTED, got LOGGED_OUT remotely, a RESTRICTED code was received, or history backfill
   * flipped PENDING → RUNNING / COMPLETE. Payload is deliberately a partial — callers send only
   * the fields they changed so the FE merges them into its cached row.
   */
  emitWhatsAppNumberUpdated(
    organizationId: string,
    payload: WhatsAppNumberUpdatedPayload,
  ): void {
    this.server.to(orgRoom(organizationId)).emit(SOCKET_EVENTS.WHATSAPP_NUMBER_UPDATED, payload);
  }

  /**
   * One event per chat completed during Chapter 9 backfill. The UI accumulates `messagesImported`
   * and divides `chatsDone / chatsTotal` for the progress bar. `chatsTotal` is `null` until the
   * first chats page has been fetched (the worker publishes it as soon as it knows).
   */
  emitHistoryProgress(organizationId: string, payload: HistoryProgressPayload): void {
    this.server
      .to(orgRoom(organizationId))
      .emit(SOCKET_EVENTS.WHATSAPP_NUMBER_HISTORY_PROGRESS, payload);
  }
}

const orgRoom = (orgId: string): string => `org:${orgId}`;
const userRoom = (userId: string): string => `user:${userId}`;
