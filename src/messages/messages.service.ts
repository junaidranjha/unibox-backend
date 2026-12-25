import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { MessageDto, SendMessageDto } from 'src/conversations/dto/conversation.dto';

@Injectable()
export class MessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly whatsapp: WhatsAppService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async send(
    user: AuthenticatedUser,
    conversationId: string,
    dto: SendMessageDto,
  ): Promise<MessageDto> {
    const text = dto.text.trim();
    if (!text) throw new BadRequestException('text required');

    const conv = await this.conversations.loadAccessible(user, conversationId);
    const number = await this.prisma.whatsAppNumber.findUniqueOrThrow({
      where: { id: conv.whatsappNumberId },
    });
    if (!number.isActive) {
      throw new BadRequestException(
        'This WhatsApp number is disabled or disconnected. Reconnect it before sending messages.',
      );
    }

    const placeholder = await this.conversations.recordOutboundPlaceholder({
      conversationId,
      organizationId: user.organizationId,
      sentByUserId: user.userId,
      text,
    });

    // Emit optimistic update immediately so the sender's UI reflects pending status.
    this.realtime.emitMessageCreated(user.organizationId, conv.whatsappNumberId, {
      conversationId,
      message: this.conversations.messageToDto(placeholder),
    });

    try {
      const { waMessageId } = await this.whatsapp.sendText({
        provider: number.provider,
        phoneNumberId: number.phoneNumberId,
        accessToken: number.accessToken,
        to: conv.contact.waId,
        body: text,
      });
      const sent = await this.conversations.markMessageSent(placeholder.id, waMessageId);
      const dtoSent = this.conversations.messageToDto(sent);
      this.realtime.emitMessageUpdated(user.organizationId, conv.whatsappNumberId, {
        conversationId,
        message: dtoSent,
      });
      return dtoSent;
    } catch (err) {
      const failed = await this.conversations.markMessageFailed(
        placeholder.id,
        err instanceof Error ? err.message : 'send failed',
      );
      const dtoFailed = this.conversations.messageToDto(failed);
      this.realtime.emitMessageUpdated(user.organizationId, conv.whatsappNumberId, {
        conversationId,
        message: dtoFailed,
      });
      throw new BadRequestException(dtoFailed.errorMessage ?? 'send failed');
    }
  }
}
