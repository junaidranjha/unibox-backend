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
} as const;

interface MessagePayload {
  conversationId: string;
  message: MessageDto;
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
}

const orgRoom = (orgId: string): string => `org:${orgId}`;
const userRoom = (userId: string): string => `user:${userId}`;
