import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { MessageDirection, WhatsAppProvider } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { MessageDto, ReactDto } from 'src/conversations/dto/conversation.dto';
import { isDeleted } from 'src/conversations/message-label';
import { noteReaction, reactionBy, refuseReaction, replacedBy, showReaction } from 'src/conversations/sent-reactions';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { isPassing, isTooLate, OUTCOME_UNKNOWN, REFUSED, replyTimeOver, WhatsAppSendError } from 'src/whatsapp/send-error';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { MessagesService } from './messages.service';

const DAY_MS = 24 * 60 * 60_000;
/** WhatsApp's rule. */
const REACT_DAYS = 30;
/** One emoji, also one that is made of several signs. */
const ONE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');

/**
 * Reactions to a customer's message. WhatsApp shows one for the whole number, so a new one replaces what a
 * teammate or somebody on the phone gave. It can still refuse one later (see WebhookProcessor).
 */
@Injectable()
export class ReactionsService {
  private readonly logger = new Logger(ReactionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly messages: MessagesService,
    private readonly whatsapp: WhatsAppService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** The last one per message. Within this process only. */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** One after the other for each message, because the customer sees what WhatsApp got last. */
  async react(user: AuthenticatedUser, conversationId: string, messageId: string, dto: ReactDto): Promise<MessageDto> {
    const before = this.queues.get(messageId) ?? Promise.resolve();
    const current = before.catch(() => undefined).then(() => this.give(user, conversationId, messageId, dto));
    this.queues.set(messageId, current);
    try {
      return await current;
    } finally {
      if (this.queues.get(messageId) === current) this.queues.delete(messageId);
    }
  }

  private async give(user: AuthenticatedUser, conversationId: string, messageId: string, { emoji, undo }: ReactDto): Promise<MessageDto> {
    if (emoji !== null && !ONE_EMOJI.test(emoji)) throw new BadRequestException('Choose one emoji.');
    let { conv, number } = await this.messages.loadForSending(user, conversationId);
    let message = await this.conversations.withReactions(conv.id, messageId);
    if (!message) {
      // The chat can have been joined to another one just now. Whether this person may see that one is asked again.
      ({ conv, number } = await this.messages.loadForSending(user, conversationId));
      message = await this.conversations.withReactions(conv.id, messageId);
    }
    if (!message) throw new NotFoundException();
    if (number.provider === WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException(`Reactions do not work on ${number.displayName} yet.`);
    }
    if (message.direction !== MessageDirection.INBOUND || !message.waMessageId || isDeleted(message.type, message.metadata)) {
      throw new BadRequestException('You cannot react to this message.');
    }
    if (Date.now() - message.createdAt.getTime() >= REACT_DAYS * DAY_MS) {
      throw new BadRequestException(`WhatsApp allows reactions only to messages of the last ${REACT_DAYS} days.`);
    }

    let by: { userId: string | null; isFromPhone?: boolean } = { userId: user.userId };
    if (undo) {
      const before = await replacedBy(this.prisma, message, user.userId);
      if (!before || before.emoji !== emoji) throw new ConflictException('This reaction has changed since.');
      by = before.by;
    } else if (emoji === message.ownReaction && (!emoji || reactionBy(message)?.userId === user.userId)) {
      return this.conversations.messageToDto(message); // it is like that already
    }

    const reaction = await noteReaction(this.prisma, message, { ...by, askedById: user.userId }, emoji);
    try {
      const route = this.messages.route(number, messageId);
      const { waMessageId } = await this.whatsapp.sendReaction({ ...route, messageId: message.waMessageId, emoji });
      await showReaction(this.prisma, reaction, waMessageId);
    } catch (err) {
      this.logger.warn(`Reaction to message ${messageId} not sent: ${(err as Error).message}`);
      await refuseReaction(this.prisma, { id: reaction.id });
      const chatId = await this.chatOf(messageId);
      const { reason } = await this.messages.refusal(number, { conversationId: chatId, createdAt: reaction.createdAt }, err);
      await this.conversations.publish(chatId); // the time to reply may have ended with this
      if (err instanceof WhatsAppSendError && isTooLate(err.code)) throw new BadRequestException(replyTimeOver(number.onPhoneApp));
      if (err instanceof WhatsAppSendError && !isPassing(err.reason)) {
        throw new BadRequestException(reason === REFUSED ? 'WhatsApp did not accept it.' : reason);
      }
      // The page offers "Try again" for this one. Giving the same reaction twice does no harm, so also when the
      // outcome is unknown.
      throw new UnprocessableEntityException(reason === OUTCOME_UNKNOWN ? 'WhatsApp did not answer.' : reason);
    }
    const chatId = await this.chatOf(messageId);
    const changed = await this.conversations.withReactions(chatId, messageId);
    if (!changed) throw new NotFoundException();
    const dto = await this.conversations.messageToDto(changed);
    this.realtime.emitMessageUpdated(user.organizationId, number.id, { conversationId: chatId, message: dto });
    return dto;
  }

  /** While WhatsApp answered, the chat can have been joined to another one. */
  private async chatOf(messageId: string): Promise<string> {
    return (await this.prisma.message.findUniqueOrThrow({ where: { id: messageId }, select: { conversationId: true } })).conversationId;
  }
}
