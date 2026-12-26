import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Message, WhatsAppNumber } from '@prisma/client';
import { MessageType } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import {
  isTooLate,
  replyTimeOver,
  tooLateReason,
  NEEDS_NEW_TOKEN,
  OUTCOME_UNKNOWN,
  TOKEN_REFUSED,
  WhatsAppSendError,
} from 'src/whatsapp/send-error';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { cannotSend, Cause } from 'src/whatsapp-numbers/number-outages';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { ConversationsService, type ConversationRow } from 'src/conversations/conversations.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type {
  MessageDto,
  SendMediaDto,
  SendMessageDto,
} from 'src/conversations/dto/conversation.dto';
import { checkFile, kindOf, MESSAGE_TYPES, type UploadedFile } from './outgoing-file';
import { APP_NAME } from 'src/common/brand';

/**
 * Sending. Once a message is stored, a provider's refusal is part of the message (status FAILED and
 * a reason), not an error response: the message exists and can be tried again.
 */
@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly whatsapp: WhatsAppService,
    private readonly realtime: RealtimeGateway,
    private readonly storage: MediaStorageService,
    private readonly credentials: CredentialsService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly blocks: NumberBlocksService,
  ) {}

  async send(
    user: AuthenticatedUser,
    conversationId: string,
    dto: SendMessageDto,
  ): Promise<MessageDto> {
    const text = dto.text.trim();
    if (!text) throw new BadRequestException('Write a message first');
    const { conv, number } = await this.loadForSending(user, conversationId);

    const { message, created } = await this.conversations.recordOutboundPlaceholder({
      conversationId,
      organizationId: user.organizationId,
      sentByUserId: user.userId,
      text,
      clientId: dto.clientId,
    });
    return created ? this.deliver(conv, number, message, 'created') : this.dto(message);
  }

  async sendMedia(
    user: AuthenticatedUser,
    conversationId: string,
    file: UploadedFile | undefined,
    dto: SendMediaDto,
  ): Promise<MessageDto> {
    const { kind, mimeType, fileName } = checkFile(file);
    const caption = dto.caption?.replace(/\0/g, '').trim() || undefined;
    if (caption && kind === 'audio') {
      throw new BadRequestException('WhatsApp does not allow text with an audio file. Send it separately.');
    }
    const { conv, number } = await this.loadForSending(user, conversationId);

    const mediaUrl = await this.storage.save(conversationId, file!.buffer, mimeType);
    let recorded: Awaited<ReturnType<ConversationsService['recordOutboundPlaceholder']>>;
    try {
      recorded = await this.conversations.recordOutboundPlaceholder({
        conversationId,
        organizationId: user.organizationId,
        sentByUserId: user.userId,
        type: MESSAGE_TYPES[kind],
        text: caption,
        mediaUrl,
        fileName,
        clientId: dto.clientId,
      });
    } catch (err) {
      await this.storage.remove(mediaUrl);
      throw err;
    }
    if (recorded.created) return this.deliver(conv, number, recorded.message, 'created');
    await this.storage.remove(mediaUrl); // a repeated request: the first one's file is in use
    return this.dto(recorded.message);
  }

  /** Try a refused message again. The same message is reused, so there is never a second copy. */
  async retry(
    user: AuthenticatedUser,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDto> {
    const { conv, number } = await this.loadForSending(user, conversationId);
    const message = await this.conversations.claimForRetry(conversationId, messageId);
    if (!message) {
      const exists = await this.prisma.message.findFirst({
        where: { id: messageId, conversationId },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException();
      throw new ConflictException('This message cannot be sent again. It may already be on its way.');
    }
    return this.deliver(conv, number, message, 'updated');
  }

  private async loadForSending(
    user: AuthenticatedUser,
    conversationId: string,
  ): Promise<{ conv: ConversationRow; number: WhatsAppNumber }> {
    const conv = await this.conversations.loadAccessible(user, conversationId);
    const number = await this.prisma.whatsAppNumber.findUniqueOrThrow({
      where: { id: conv.whatsappNumberId },
    });
    if (!number.isActive) {
      throw new BadRequestException(`${number.displayName} is turned off, so nothing was sent.`);
    }
    if (!number.isConnected) {
      throw new BadRequestException(`${number.displayName} is not connected, so nothing was sent.`);
    }
    const reason = await cannotSend(this.prisma, number);
    if (reason === Cause.BLOCKED) {
      throw new BadRequestException(`WhatsApp has blocked sending from ${number.displayName}, so nothing was sent.`);
    }
    if (reason) {
      throw new BadRequestException(`Meta no longer accepts the access to ${number.displayName}, so nothing was sent.`);
    }
    if (!this.conversations.toDto(conv).canReply) throw new BadRequestException(replyTimeOver(number.onPhoneApp));
    return { conv, number };
  }

  private async deliver(
    conv: ConversationRow,
    number: WhatsAppNumber,
    message: Message,
    event: 'created' | 'updated',
  ): Promise<MessageDto> {
    const { organizationId, id: conversationId } = conv;
    const payload = { conversationId, message: this.dto(message) };
    // Tell the team at once, so everyone sees the message as "sending".
    if (event === 'created') this.realtime.emitMessageCreated(organizationId, number.id, payload);
    else this.realtime.emitMessageUpdated(organizationId, number.id, payload);

    let result: Message;
    try {
      const { waMessageId } = await this.sendToProvider(number, conv.contact.waId, message);
      result = await this.conversations.markMessageSent(message.id, waMessageId);
    } catch (err) {
      this.logger.warn(`Message ${message.id} not sent: ${(err as Error).message}`);
      let failure = err instanceof WhatsAppSendError ? err : { reason: OUTCOME_UNKNOWN, canRetry: false };
      const code = err instanceof WhatsAppSendError ? err.code : undefined;
      if (isTooLate(code)) {
        await this.conversations.closeReplyWindow(message);
        failure = { reason: tooLateReason(number.onPhoneApp), canRetry: false };
      } else if (code === TOKEN_REFUSED && (await this.numbers.tokenRefused(number))) {
        failure = { reason: NEEDS_NEW_TOKEN, canRetry: true };
      }
      await this.blocks.noteRefusal(number, code);
      result = await this.conversations.markMessageFailed(message.id, failure);
    }
    const dto = this.dto(result);
    this.realtime.emitMessageUpdated(organizationId, number.id, { conversationId, message: dto });
    await this.conversations.publish(conversationId);
    return dto;
  }

  private async sendToProvider(
    number: WhatsAppNumber,
    to: string,
    message: Message,
  ): Promise<{ waMessageId: string }> {
    let accessToken: string;
    try {
      accessToken = this.credentials.decrypt(number.accessToken);
    } catch (err) {
      throw new WhatsAppSendError(
        `token of number ${number.id} not readable: ${(err as Error).message}`,
        `${APP_NAME} could not use this number. Tell the person who runs your ${APP_NAME} server.`,
        true,
      );
    }
    const route = {
      provider: number.provider,
      phoneNumberId: number.phoneNumberId,
      accessToken,
      to,
    };
    if (message.type === MessageType.TEXT) {
      return this.whatsapp.sendText({ ...route, body: message.text ?? '' });
    }
    let file: { data: Buffer; mimeType: string };
    try {
      file = await this.storage.read(message.mediaUrl);
    } catch (err) {
      throw new WhatsAppSendError(
        `stored file missing: ${(err as Error).message}`,
        'The file is no longer available. Attach it again.',
        false,
      );
    }
    return this.whatsapp.sendMedia({
      ...route,
      ...file,
      kind: kindOf(file.mimeType),
      fileName: message.fileName ?? undefined,
      caption: message.text ?? undefined,
    });
  }

  private dto(message: Message): MessageDto {
    return this.conversations.messageToDto(message);
  }
}
