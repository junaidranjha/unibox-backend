import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Message, WhatsAppNumber } from '@prisma/client';
import { ApprovedCategory, ApprovedPurpose, MessageStatus, MessageType, Role, WhatsAppProvider } from '@prisma/client';
import type { SendApprovedDto } from 'src/approved-messages/approved-message.dto';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { filledIn, inOrder } from 'src/approved-messages/text';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { Address, SendTextResponse, WhatsAppRoute } from 'src/whatsapp/whatsapp.types';
import {
  AD_TERMS,
  isOutOfDate,
  isTooLate,
  replyTimeOver,
  tooLateReason,
  NEEDS_NEW_TOKEN,
  OUTCOME_UNKNOWN,
  TOKEN_REFUSED,
  wantsAdTerms,
  WhatsAppSendError,
} from 'src/whatsapp/send-error';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { cannotSend, Cause } from 'src/whatsapp-numbers/number-outages';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { visibleConversationsWhere } from 'src/conversations/conversation-visibility';
import { ConversationsService, type AlongsideFirst, type ConversationRow } from 'src/conversations/conversations.service';
import { isHidden } from 'src/conversations/hidden-number';
import { chatJoined } from 'src/conversations/joined-chats';
import { sameNumber } from 'src/conversations/same-number';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type {
  MessageDto,
  SendMediaDto,
  SendMessageDto,
} from 'src/conversations/dto/conversation.dto';
import { ApprovedSendingService, type ApprovedToSend } from './approved-sending.service';
import { checkFile, kindOf, MESSAGE_TYPES, type UploadedFile } from './outgoing-file';
import { APP_NAME } from 'src/common/brand';

const DAY = 24 * 60 * 60_000;
/** Also when their two chats were just joined: choosing them again finds the one that is left. */
export const NO_CHAT_WITH = 'You no longer have this chat with the customer. Choose them again.';
const NOT_AGAIN = 'This message cannot be sent again. It may already be on its way.';
/** Meta's limit for the text of a message with a button. */
const MAX_ASK_LENGTH = 1024;

/** Somebody to write to first: a number, digits only and already checked, or a customer known from another number of ours. */
export type FirstTo = { waId: string; name?: string } | { contactId: string };
/** Official numbers start with an approved message. QR numbers have none and use their own words. */
export type FirstMessage = SendApprovedDto | { text: string; clientId: string };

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
    private readonly approved: ApprovedSendingService,
    private readonly approvedSync: ApprovedSyncService,
  ) {}

  async send(
    user: AuthenticatedUser,
    chatId: string,
    dto: SendMessageDto,
  ): Promise<MessageDto> {
    const text = dto.text.trim();
    if (!text) throw new BadRequestException('Write a message first');
    const { conv, number } = await this.loadForSending(user, chatId);
    const conversationId = conv.id;
    if (dto.asksForNumber) this.checkAsk(conv, number, text);

    const { message, created } = await this.conversations.recordOutboundPlaceholder({
      conversationId,
      organizationId: user.organizationId,
      sentByUserId: user.userId,
      text,
      clientId: dto.clientId,
      quotedWaId: await this.quoted(number, conversationId, dto),
      asksForNumber: dto.asksForNumber,
    });
    return created ? this.deliver(conv, number, message, 'created') : this.dto(message);
  }

  async sendMedia(
    user: AuthenticatedUser,
    chatId: string,
    file: UploadedFile | undefined,
    dto: SendMediaDto,
  ): Promise<MessageDto> {
    const { kind, mimeType, fileName } = checkFile(file);
    const caption = dto.caption?.replace(/\0/g, '').trim() || undefined;
    if (caption && kind === 'audio') {
      throw new BadRequestException('WhatsApp does not allow text with an audio file. Send it separately.');
    }
    const { conv, number } = await this.loadForSending(user, chatId);
    const conversationId = conv.id;
    const quotedWaId = await this.quoted(number, conversationId, dto);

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
        quotedWaId,
      });
    } catch (err) {
      await this.storage.remove(mediaUrl);
      throw err;
    }
    if (recorded.created) return this.deliver(conv, number, recorded.message, 'created');
    await this.storage.remove(mediaUrl); // a repeated request: the first one's file is in use
    return this.dto(recorded.message);
  }

  /** Send an approved message, the only kind WhatsApp delivers once the 24 hours are over. */
  async sendApproved(user: AuthenticatedUser, chatId: string, dto: SendApprovedDto): Promise<MessageDto> {
    const conv = await this.conversations.loadCurrent(user, chatId);
    const conversationId = conv.id;
    const { clientId } = dto;
    // It went out before, and only our answer got lost. It must not be refused now because of itself, or because the
    // number is off by now.
    const before = await this.prisma.message.findUnique({ where: { conversationId_clientId: { conversationId, clientId } } });
    if (before) return this.dto((await this.conversations.withReactions(conversationId, before.id)) ?? before);
    const number = await this.numberFor(conv);
    const toSend = await this.approved.check(conv, number, dto).catch(async (err: unknown) => {
      // Joined just now. The one that went out before moved along, so nobody may be told that it did not go out.
      throw (await this.prisma.conversation.count({ where: { id: conversationId } })) ? err : chatJoined();
    });
    const { message, values, category } = toSend;
    const { message: stored, created } = await this.conversations.recordOutboundPlaceholder({
      conversationId,
      organizationId: user.organizationId,
      sentByUserId: user.userId,
      text: filledIn(message.text, values),
      clientId,
      asksForNumber: message.purpose === ApprovedPurpose.ASK_NUMBER,
      approved: { id: message.id, values, category, afterId: dto.afterId, agreed: dto.agreed },
    });
    return created ? this.deliver(conv, number, stored, 'created', toSend) : this.dto(stored);
  }

  /**
   * Write to somebody who has no chat on this number. The chat goes to whoever writes, and is stored together with its
   * message and with what `alongside` adds, or not at all. A repeat with the same clientId is not sent twice.
   */
  async startChat(
    user: AuthenticatedUser,
    whatsappNumberId: string,
    to: FirstTo,
    first: FirstMessage,
    alongside: AlongsideFirst,
  ): Promise<{ conversationId: string; message: MessageDto }> {
    const { organizationId, userId } = user;
    const number = await this.prisma.whatsAppNumber.findFirst({ where: { id: whatsappNumberId, organizationId } });
    if (!number) throw new NotFoundException();
    await this.checkMayStart(user, number);
    const who = await this.findRecipient(user, number, to);
    const sentBefore = await this.chatThere(user, number, who.contact.waId, first.clientId);
    if (sentBefore) return sentBefore;
    await this.checkConnected(number);

    const isApproved = 'approvedMessageId' in first;
    const toSend = isApproved ? await this.approved.checkFirst(who, number, first) : undefined;
    const text = toSend ? filledIn(toSend.message.text, toSend.values) : isApproved ? '' : first.text.trim();
    if (!text) throw new BadRequestException('Write a message first');
    if (!toSend && number.provider !== WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException('Nothing was sent. WhatsApp only lets you start with a message it has approved.');
    }
    const stored = await this.conversations.openWith({
      organizationId,
      whatsappNumberId,
      sentByUserId: userId,
      to: isHidden(who.contact) ? { contactId: who.contactId!, userId: who.customerUserId! } : {
            waId: who.contact.waId, name: who.name,
            isPrivate: number.provider === WhatsAppProvider.UNOFFICIAL, // it can be somebody's private phone
          },
      text,
      clientId: first.clientId,
      approved: toSend && { id: toSend.message.id, values: toSend.values, category: toSend.category },
      alongside,
    });
    if (!stored) {
      const now = await this.chatThere(user, number, who.contact.waId, first.clientId);
      if (now) return now;
      throw new ConflictException('This chat has just changed, so nothing was sent.');
    }
    const { conversationId } = stored;
    await this.conversations.publish(conversationId, 'created');
    const message = await this.deliver({ id: conversationId, organizationId, whatsappNumberId }, number, stored, 'created', toSend, true);
    return { conversationId, message };
  }

  /** Whoever works on the number. WhatsApp can block a QR number for writing to strangers, so that is up to owners and admins. */
  private async checkMayStart(user: AuthenticatedUser, number: WhatsAppNumber): Promise<void> {
    const { organizationId, id: whatsappNumberId, displayName } = number;
    if (!(await this.conversations.userCanAccess(user, { organizationId, whatsappNumberId, assignment: null }))) {
      throw new ForbiddenException(`You do not work on ${displayName}, so nothing was sent.`);
    }
    if (number.provider === WhatsAppProvider.UNOFFICIAL && user.role === Role.AGENT) {
      throw new ForbiddenException(`Only owners and admins write first from ${displayName}, so nothing was sent.`);
    }
  }

  private async findRecipient(user: AuthenticatedUser, number: WhatsAppNumber, to: FirstTo) {
    const { organizationId } = user;
    if ('waId' in to) {
      if (!/^[1-9]\d{6,14}$/.test(to.waId)) throw new BadRequestException('Nothing was sent. Enter a complete phone number.');
      const known = await this.prisma.contact.findMany({ where: { organizationId, waId: { in: sameNumber(to.waId) } }, include: { conversations: { select: { whatsappNumberId: true } } } });
      const here = known.find((c) => c.conversations.some((v) => v.whatsappNumberId === number.id));
      const contact = here ?? known.find((c) => c.waId === to.waId) ?? known[0];
      return { contactId: contact?.id ?? null, contact: { waId: contact?.waId ?? to.waId }, customerUserId: null, name: to.name?.trim() || undefined };
    }
    const chat = { ...visibleConversationsWhere(user), contactId: to.contactId };
    const seen = await this.prisma.conversation.findFirst({ where: chat, include: { contact: true } });
    if (!seen) throw new NotFoundException(NO_CHAT_WITH);
    const { contact, contactId } = seen;
    if (!isHidden(contact)) return { contactId, contact, customerUserId: null };
    const customerUserId = await this.approved.idFor(number, contactId);
    if (!customerUserId) {
      throw new ConflictException(`Nothing was sent. This customer hides their phone number, so ${number.displayName} cannot write to them first.`);
    }
    return { contactId, contact, customerUserId };
  }

  /** There is a chat already: whoever asks for the second time gets the answer to the first, everybody else is refused. */
  private async chatThere(user: AuthenticatedUser, number: WhatsAppNumber, waId: string, clientId: string) {
    const { organizationId, userId } = user;
    const mine = await this.prisma.message.findFirst({
      // This chat is as old as its first message. So only a few have to be looked through.
      where: { clientId, sentByUserId: userId, conversation: { organizationId, whatsappNumberId: number.id, createdAt: { gt: new Date(Date.now() - DAY) } } },
      select: { id: true, conversationId: true },
    });
    if (mine) {
      const message = await this.conversations.withReactions(mine.conversationId, mine.id);
      if (message) return { conversationId: mine.conversationId, message: await this.dto(message) };
    }
    const chat = await this.prisma.conversation.findFirst({
      where: { organizationId, whatsappNumberId: number.id, contact: { waId: { in: sameNumber(waId) } } },
      include: { assignment: true },
    });
    if (!chat) return null;
    const refused = (code: 'CHAT_EXISTS' | 'TEAMMATE_HAS_CHAT', message: string, more: object = {}) =>
      new ConflictException({ statusCode: 409, error: 'Conflict', code, message, ...more });
    throw (await this.conversations.userCanAccess(user, chat))
      ? refused('CHAT_EXISTS', 'Nothing was sent, because you already have a chat with this person.', { conversationId: chat.id })
      : refused('TEAMMATE_HAS_CHAT', 'Nothing was sent, because a teammate already has a chat with this person.');
  }

  /** Try a refused message again. The same message is reused, so there is never a second copy. */
  async retry(
    user: AuthenticatedUser,
    chatId: string,
    messageId: string,
  ): Promise<MessageDto> {
    const { conv, number } = await this.loadConnected(user, chatId);
    const conversationId = conv.id;
    const before = await this.prisma.message.findFirst({ where: { id: messageId, conversationId } });
    let toSend: ApprovedToSend | undefined;
    if (before?.approvedMessageId && !before.canRetry) throw new ConflictException(NOT_AGAIN);
    // An approved one costs money, so everything has to be as true as the first time.
    if (before?.approvedMessageId) toSend = await this.approved.check(conv, number, {
      approvedMessageId: before.approvedMessageId,
      values: (before.approvedValues ?? {}) as Record<string, string>,
      text: before.text ?? '',
      isAdvertising: before.approvedCategory === ApprovedCategory.MARKETING,
    });
    else this.checkReplyTime(conv, number);
    const message = await this.conversations.claimForRetry(conversationId, messageId);
    if (!message) {
      if (!before) throw new NotFoundException();
      throw (await this.prisma.conversation.count({ where: { id: conversationId } })) ? new ConflictException(NOT_AGAIN) : chatJoined();
    }
    return this.deliver(conv, number, message, 'updated', toSend);
  }

  /**
   * What a number says by itself. Not twice with the same `clientId`. Returns once it is stored: WhatsApp can take
   * seconds to answer, and the customer's next message must not wait for that.
   */
  async sendAutomatic(number: WhatsAppNumber, conversationId: string, message: { text: string; clientId: string }): Promise<void> {
    if (await cannotSend(this.prisma, number)) return;
    const { organizationId } = number;
    const recorded = await this.conversations.recordOutboundPlaceholder({ conversationId, organizationId, sentByUserId: null, ...message });
    if (!recorded.created) return;
    void this.deliver({ id: conversationId, organizationId, whatsappNumberId: number.id }, number, recorded.message, 'created').catch((err: Error) =>
      this.logger.error(`Automatic message ${recorded.message.id} left without a result: ${err.message}`),
    );
  }

  private async quoted(
    number: WhatsAppNumber,
    conversationId: string,
    { replyTo: messageId, clientId }: { replyTo?: string; clientId?: string },
  ): Promise<string | undefined> {
    if (!messageId) return undefined;
    if (number.provider === WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException(`${number.displayName} cannot reply to one message yet, so nothing was sent.`);
    }
    const id = await this.conversations.quotableId(conversationId, messageId);
    // It went out before, and only our answer got lost. Then its clientId finds it.
    if (!id && clientId && (await this.prisma.message.count({ where: { conversationId, clientId } }))) return undefined;
    if (!id && !(await this.prisma.conversation.count({ where: { id: conversationId } }))) throw chatJoined();
    if (!id) throw new BadRequestException('You cannot reply to that message any more, so nothing was sent. Send yours without it.');
    return id;
  }

  private checkAsk({ contact }: ConversationRow, number: WhatsAppNumber, text: string): void {
    if (!isHidden(contact)) throw new BadRequestException('You already have the number of this customer, so nothing was sent.');
    if (number.provider !== WhatsAppProvider.META) {
      throw new BadRequestException(`${number.displayName} cannot ask for a phone number, so nothing was sent.`);
    }
    if (text.length > MAX_ASK_LENGTH) {
      throw new BadRequestException(`WhatsApp allows ${MAX_ASK_LENGTH.toLocaleString('en')} characters here, so nothing was sent.`);
    }
  }

  /** The chat and its number, if something can be sent there now. Its id can be another one (see loadCurrent). */
  async loadForSending(user: AuthenticatedUser, conversationId: string): Promise<{ conv: ConversationRow; number: WhatsAppNumber }> {
    const { conv, number } = await this.loadConnected(user, conversationId);
    this.checkReplyTime(conv, number);
    return { conv, number };
  }

  private checkReplyTime(conv: ConversationRow, number: WhatsAppNumber): void {
    if (!this.conversations.toDto(conv).canReply) throw new BadRequestException(replyTimeOver(number.onPhoneApp));
  }

  /** The same, also when WhatsApp now takes only approved messages for this customer. */
  private async loadConnected(user: AuthenticatedUser, conversationId: string): Promise<{ conv: ConversationRow; number: WhatsAppNumber }> {
    const conv = await this.conversations.loadCurrent(user, conversationId);
    return { conv, number: await this.numberFor(conv) };
  }

  /** The number of this chat, if it can send now. */
  private async numberFor({ whatsappNumberId: id }: ConversationRow): Promise<WhatsAppNumber> {
    const number = await this.prisma.whatsAppNumber.findUniqueOrThrow({ where: { id } });
    await this.checkConnected(number);
    return number;
  }

  private async checkConnected(number: WhatsAppNumber): Promise<void> {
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
  }

  private async deliver(
    conv: Pick<ConversationRow, 'id' | 'organizationId' | 'whatsappNumberId'>,
    number: WhatsAppNumber,
    message: Message,
    event: 'created' | 'updated',
    toSend?: ApprovedToSend,
    isFirst = false,
  ): Promise<MessageDto> {
    const { organizationId, id: conversationId } = conv;
    const payload = { conversationId, message: await this.dto(message) };
    // Tell the team at once, so everyone sees the message as "sending".
    if (event === 'created') this.realtime.emitMessageCreated(organizationId, number.id, payload);
    else this.realtime.emitMessageUpdated(organizationId, number.id, payload);

    let result: Message;
    let waId: string | undefined;
    try {
      let waMessageId: string;
      ({ waMessageId, waId } = await this.sendToProvider(number, message, toSend));
      result = await this.conversations.markMessageSent(message.id, waMessageId);
    } catch (err) {
      this.logger.warn(`Message ${message.id} not sent: ${(err as Error).message}`);
      result = await this.conversations.markMessageFailed(message.id, await this.refusal(number, message, err));
    }
    if (isFirst && waId) {
      await this.conversations.learnWaId(conv, waId).catch((err: Error) => this.logger.error(`Chat ${conversationId} keeps the number we wrote to: ${err.message}`));
    }
    const dto = await this.dto(result);
    // Not the id from before: the chat can have been joined to another one meanwhile.
    this.realtime.emitMessageUpdated(organizationId, number.id, { conversationId: result.conversationId, message: dto });
    await this.conversations.publish(result.conversationId).catch((err: unknown) => {
      // Joined at this very moment, which has told the team already. The message is on its way, so this is no failure.
      if (!(err instanceof NotFoundException)) throw err;
    });
    // With openFrom, somebody has decided already.
    const open = result.status === MessageStatus.FAILED || result.openFrom ? [] : await this.conversations.stillOpen(result);
    return open.length ? { ...dto, stillWaiting: open.length } : dto;
  }

  /** Remember what a refusal says about the chat and its number. Returns what to tell people. */
  async refusal(
    number: WhatsAppNumber,
    asked: Pick<Message, 'conversationId' | 'createdAt'> & Partial<Pick<Message, 'approvedMessageId' | 'approvedCategory'>>,
    err: unknown,
  ): Promise<{ reason: string; canRetry: boolean; code?: number }> {
    const code = err instanceof WhatsAppSendError ? err.code : undefined;
    await this.blocks.noteRefusal(number, code, { isReply: !asked.approvedMessageId });
    if (isTooLate(code)) {
      await this.conversations.closeReplyWindow(asked);
      return { reason: tooLateReason(number.onPhoneApp), canRetry: false };
    }
    if (isOutOfDate(code)) await this.approvedSync.readSoon(number);
    if (code === TOKEN_REFUSED && (await this.numbers.tokenRefused(number))) return { reason: NEEDS_NEW_TOKEN, canRetry: true };
    if (wantsAdTerms(code, asked.approvedCategory)) return { ...AD_TERMS, code };
    return err instanceof WhatsAppSendError ? err : { reason: OUTCOME_UNKNOWN, canRetry: false };
  }

  private async sendToProvider(
    number: WhatsAppNumber,
    message: Message,
    toSend?: ApprovedToSend,
  ): Promise<SendTextResponse> {
    const route = this.route(number, message.id);
    if (toSend) {
      const { metaName, language, text } = toSend.message;
      const isAdvertising = toSend.category === ApprovedCategory.MARKETING;
      return this.whatsapp.sendTemplate({ ...route, name: metaName ?? '', language, values: inOrder(text, toSend.values), isAdvertising });
    }
    const replyTo = message.quotedWaId ?? undefined;
    if (message.asksForNumber) return this.whatsapp.sendNumberRequest({ ...route, body: message.text ?? '', replyTo });
    if (message.type === MessageType.TEXT) {
      return this.whatsapp.sendText({ ...route, body: message.text ?? '', replyTo });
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
      replyTo,
    });
  }

  /** How to reach the customer of this message from this number. */
  route(number: WhatsAppNumber, messageId: string): WhatsAppRoute & { to: () => Promise<Address> } {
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
    return { provider: number.provider, phoneNumberId: number.phoneNumberId, accessToken, to: () => this.conversations.addressOf(messageId) };
  }

  private dto(message: Message): Promise<MessageDto> {
    return this.conversations.messageToDto(message);
  }
}
