import { InjectQueue, Processor } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import {
  ApprovedCategory,
  MessageDirection,
  MessageStatus,
  MessageType,
  Prisma,
  WhatsAppProvider,
  type Message,
  type WhatsAppNumber,
} from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { cleanFileName } from 'src/media/stored-filename';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import { AutoMessagesService } from 'src/number-hours/auto-messages.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import {
  QUEUE_NAMES,
  type MediaJobData,
  type WebhookEventData,
  type WebhookJobData,
} from 'src/queues/queue.constants';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import { isKnown, newerIdOf, type CustomerIds } from 'src/conversations/customer-identity';
import { isDeleted } from 'src/conversations/message-label';
import { isReacting, refuseReaction } from 'src/conversations/sent-reactions';
import { explainCloudError, isOutOfDate, isTooLate } from 'src/whatsapp/send-error';
import type { MetaMessage, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';
import { cloudChanges, digitsOf, extractContent, listOf, reactionOf, sharedNumber, usernameOf } from './cloud-events';
import { forgetSetAside, setAside } from './messages-without-number';
import { SavedEventWorker, type Attempt, type Rest } from './saved-event.worker';
import { WebhookInboxService } from './webhook-inbox.service';

/** A message from a provider, before we store it. */
interface IncomingContent {
  waMessageId: string;
  type: MessageType;
  text?: string;
  fileName?: string;
  metadata: Prisma.InputJsonValue;
  /** When it was sent (see sentAt). */
  timestamp: Date;
  /** The file itself, when the event carried it. */
  file?: { data: Buffer; mimeType: string };
  /** Where to fetch the file, when it did not. */
  remoteFile?: Omit<MediaJobData, 'messageId'>;
}

const wasDeleted = (message: Message): boolean => isDeleted(message.type, message.metadata);

@Processor(QUEUE_NAMES.WEBHOOK)
export class WebhookProcessor extends SavedEventWorker {
  constructor(
    protected readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly assignments: AssignmentsService,
    private readonly realtime: RealtimeGateway,
    private readonly config: ConfigService<Env, true>,
    private readonly unofficial: UnofficialOnboardingService,
    private readonly storage: MediaStorageService,
    private readonly credentials: CredentialsService,
    @InjectQueue(QUEUE_NAMES.MEDIA) private readonly mediaQueue: Queue<MediaJobData>,
    private readonly phoneApp: PhoneAppService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly blocks: NumberBlocksService,
    private readonly alerts: LiveAlertsService,
    private readonly autoMessages: AutoMessagesService,
    private readonly free: FreeRepliesService,
    private readonly approvedSync: ApprovedSyncService,
    protected readonly inbox: WebhookInboxService,
  ) {
    super();
  }

  protected async handle(event: WebhookEventData, attempt: Attempt): Promise<Rest | void> {
    if (event.kind === 'unofficial') {
      await this.processUnofficial(event, attempt.isRetry);
      return;
    }

    const changes = cloudChanges(event.payload);
    if (!changes) {
      this.logger.warn(`Unknown webhook object: ${(event.payload as { object?: string } | null)?.object}`);
      return;
    }
    const { numbers, unknown } = await this.numbersOf(changes, event.source);
    for (const number of numbers.values()) await this.numbers.confirmReceiving(number);
    const receivedAt = receivedAtOf(event);
    for (const { value, entryId } of changes) {
      const number = numbers.get(value.metadata?.phone_number_id ?? '');
      if (number) await this.handleCloud(number, value, entryId, attempt.isRetry, receivedAt);
    }
    return { unknownNumbers: unknown };
  }

  private async handleCloud(
    number: WhatsAppNumber,
    value: MetaWebhookValue,
    wabaId: string,
    isRetry: boolean,
    receivedAt: Date,
  ): Promise<void> {
    const keepForLater = async (field: 'messages' | 'message_echoes', msg: MetaMessage): Promise<void> => {
      if (await setAside(this.prisma, number, value, field, msg, receivedAt)) {
        this.logger.warn(`Set aside a message on number ${number.id}: Meta sent no phone number for the customer`);
      }
    };
    // Without an id a message could not be stored once, and a status could match any message.
    const withId = <T extends { id: string }>(list: T[] | undefined): T[] => listOf(list).filter((m) => m?.id);
    let hasArrived = false;
    for (const msg of withId(value.messages)) {
      if (msg.type === 'system' && (await this.isNewNumber(number, wabaId, msg))) continue;
      if (this.phoneApp.isUnwanted(number, Number(msg.timestamp))) continue;
      hasArrived = true;
      if (msg.type === 'reaction') {
        await this.react(number, msg, 'customer', receivedAt);
        continue;
      }
      const customer = await this.customerOf(number, msg.from, msg.from_user_id);
      if (await this.changeEarlier(number, msg, isRetry, false, customer)) continue;
      if (!customer) {
        await keepForLater('messages', msg);
        await this.numbers.noteInbound(number.id, sentAt(Number(msg.timestamp)));
        continue;
      }
      const { waId, userId } = customer;
      const about = value.contacts?.find((c) => (userId && c?.user_id === userId) || (waId && c?.wa_id === waId));
      await this.ingestInbound(number, isRetry, {
        ...customer,
        profileName: about?.profile?.name,
        username: about && userId ? usernameOf(about.profile) : undefined,
        ...cloudContent(msg),
      });
    }
    if (hasArrived) await this.numbers.noteArrival(number.id, receivedAt);
    // Only for numbers that people also use in the WhatsApp Business app on their phone.
    for (const msg of number.onPhoneApp ? withId(value.message_echoes) : []) {
      if (this.phoneApp.isUnwanted(number, Number(msg.timestamp))) continue;
      if (msg.type === 'reaction') {
        await this.react(number, msg, 'own', receivedAt);
        continue;
      }
      const customer = await this.customerOf(number, digitsOf(msg.to), msg.to_user_id);
      if (await this.changeEarlier(number, msg, isRetry, true, customer)) continue;
      if (!customer) await keepForLater('message_echoes', msg);
      else if (customer.waId !== digitsOf(number.displayPhone)) {
        await this.ingestSentElsewhere(number, isRetry, { ...customer, ...cloudContent(msg) });
      }
    }
    // Found by message id, so it does not matter whether Meta sends the customer's number.
    for (const status of withId(value.statuses)) {
      const mapped = statusMap[status.status];
      if (!mapped) continue;
      const code = status.errors?.[0]?.code;
      const updated = await this.conversations.updateMessageStatus(
        number.id,
        status.id,
        mapped,
        mapped === MessageStatus.FAILED ? { ...explainCloudError(code, number.onPhoneApp), code } : undefined,
      );
      if (updated && isTooLate(code)) {
        await this.conversations.closeReplyWindow(updated);
        await this.conversations.publish(updated.conversationId);
      }
      if (updated?.approvedMessageId && isOutOfDate(code)) await this.approvedSync.readSoon(number);
      if (status.pricing?.category?.startsWith('marketing')) await this.chargedAsAd(number, status.id);
      if (mapped === MessageStatus.FAILED) {
        const [error] = status.errors ?? [];
        this.logger.warn(`Delivery failed on number ${number.id}: code ${error?.code}`);
        const at = new Date(Number(status.timestamp) * 1000 || receivedAt);
        await this.blocks.noteRefusal(number, error?.code, { at, waMessageId: status.id, isReply: !updated?.approvedMessageId });
      }
      if (updated) await this.announceChange(number, updated);
      else if (mapped === MessageStatus.FAILED) await this.reactionRefused(number, status.id, code);
      await this.free.noteStatus(number, status, receivedAt);
      const userId = status.recipient_user_id;
      if (updated && userId) {
        const waId = digitsOf(value.contacts?.find((c) => c?.user_id === userId)?.wa_id);
        await this.conversations.noteRecipient(updated.organizationId, updated.conversationId, { waId, userId });
      }
    }
  }

  /** Meta names the kind it charged for. When we took the message for the cheaper one, what we know is out of date. */
  private async chargedAsAd(number: WhatsAppNumber, waMessageId: string): Promise<void> {
    const where = { waMessageId, conversation: { whatsappNumberId: number.id }, approvedCategory: ApprovedCategory.UTILITY };
    if (await this.prisma.message.findFirst({ where, select: { id: true } })) await this.approvedSync.readSoon(number);
  }

  /**
   * Who a message is from or to. Null when Meta left out the number of somebody we have no chat with, and such
   * customers are switched off. An event from before a change of number leads to who they are now.
   */
  private async customerOf(
    number: WhatsAppNumber,
    waId: string | undefined,
    userId: string | undefined,
  ): Promise<(CustomerIds & { /** Whatever it says about their number is over. */ isLate?: true }) | null> {
    const newer = userId && (await newerIdOf(this.prisma, { organizationId: number.organizationId, whatsappNumberId: number.id }, userId));
    const mayBeHidden = async (id: string): Promise<boolean> =>
      this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true }) || (await isKnown(this.prisma, number.organizationId, id));
    if (newer && (await mayBeHidden(newer))) return { userId: newer, isLate: true };
    if (waId) return { waId, userId };
    return userId && (await mayBeHidden(userId)) ? { userId } : null;
  }

  /**
   * Meta's notice that a customer has another phone number. Returns false for one to be shown as a message.
   * It decides where replies go, so it counts only when Meta itself signed it for the account of this number.
   */
  private async isNewNumber(number: WhatsAppNumber, wabaId: string, msg: MetaMessage): Promise<boolean> {
    const { type, user_id: userId, previous_user_id: previousUserId, wa_id: waId } = msg.system ?? {};
    const isAboutId = type === 'user_changed_user_id';
    if (!isAboutId && type !== 'user_changed_number') return false;
    if (!userId || number.provider !== WhatsAppProvider.META || number.wabaId !== wabaId) return isAboutId;
    const notice = { previousUserId, userId, from: digitsOf(msg.from), waId: digitsOf(waId), at: sentAt(Number(msg.timestamp)) };
    await this.conversations.changeNumber(number, notice);
    // Also when we do not know them: as a message it would open a chat under the number that is over.
    return true;
  }

  /** Meta takes every reaction and says only afterwards that it could not give it. */
  private async reactionRefused(number: WhatsAppNumber, waId: string, code: number | undefined): Promise<void> {
    const refused = await refuseReaction(this.prisma, { waId, message: { conversation: { whatsappNumberId: number.id } } });
    if (!refused) {
      // It can be faster than the answer that gave us the id. Then this event is handled again.
      if (await isReacting(this.prisma, number.id)) throw new Error('A refused message is not known yet. It may be a reaction.');
      return;
    }
    const message = await this.prisma.message.findUniqueOrThrow({ where: { id: refused.messageId } });
    const { conversationId } = message;
    if (isTooLate(code)) {
      await this.conversations.closeReplyWindow({ conversationId, createdAt: refused.createdAt });
      await this.conversations.publish(conversationId);
    }
    this.realtime.emitMessageUpdated(number.organizationId, number.id, {
      conversationId,
      message: await this.conversations.messageToDto((await this.conversations.withReactions(conversationId, message.id)) ?? message),
      refusedReactionOf: refused.askedById,
    });
  }

  /**
   * WhatsApp reports an edited or deleted message as a new one that points at the original, which is
   * found by its id. Returns false for any other message, and for an edit of a message we do not have, from
   * somebody we cannot show (see customerOf). The change can arrive before its original. An edit then takes the place
   * of the original, which is later skipped as a duplicate. Of a deleted message only the id is kept,
   * and its content is removed as soon as it is stored (see ConversationsService.applyDeletions).
   */
  private async changeEarlier(
    number: WhatsAppNumber,
    msg: MetaMessage,
    isRetry: boolean,
    isSent: boolean,
    customer: CustomerIds | null,
  ): Promise<boolean> {
    if (msg.type !== 'edit' && msg.type !== 'revoke') return false;
    const originalId = (msg.edit ?? msg.revoke)?.original_message_id;
    if (!originalId) return true;

    if (msg.type === 'revoke') {
      let deleted = await this.conversations.deleteMessage(number.id, originalId);
      if (deleted === 'unknown') {
        await this.conversations.rememberDeleted(number.id, originalId);
        await forgetSetAside(this.prisma, number.id, originalId);
        deleted = await this.conversations.deleteMessage(number.id, originalId); // it may have come meanwhile
      }
      if (!deleted || deleted === 'unknown') return true;
      if (deleted.mediaUrl) await this.storage.remove(deleted.mediaUrl);
      await this.announceChange(number, deleted.message);
      await this.conversations.publish(deleted.message.conversationId);
      return true;
    }

    const content = msg.edit?.message;
    if (!content) return true;
    const edit = { text: extractContent(content).text, editedAt: new Date(Number(msg.timestamp) * 1000) };
    let edited = await this.conversations.editMessage(number.id, originalId, edit);
    if (edited === 'unknown') {
      if (!customer) return false;
      const original = cloudContent({ ...content, from: msg.from, id: originalId, timestamp: msg.timestamp });
      if (isSent) await this.ingestSentElsewhere(number, isRetry, { ...customer, ...original });
      else await this.ingestInbound(number, isRetry, { ...customer, ...original });
      edited = await this.conversations.editMessage(number.id, originalId, edit);
    }
    if (!edited || edited === 'unknown') return true;
    await this.announceChange(number, edited);
    await this.conversations.publish(edited.conversationId);
    return true;
  }

  /** Found by the id of the message it is about. When that did not come yet, there is nothing to show yet. */
  private async react(
    number: WhatsAppNumber,
    msg: MetaMessage,
    from: 'customer' | 'own',
    receivedAt: Date,
  ): Promise<void> {
    const reaction = reactionOf(msg, receivedAt);
    if (!reaction) return;
    const { messageId, ...change } = reaction;
    const updated = await this.conversations.setReaction(number, messageId, { from, ...change });
    if (updated) await this.announceChange(number, updated);
  }

  private async announceChange(number: WhatsAppNumber, message: Message): Promise<void> {
    this.realtime.emitMessageUpdated(number.organizationId, number.id, {
      conversationId: message.conversationId,
      message: await this.conversations.messageToDto(message),
    });
  }

  /**
   * Store one inbound message, whichever provider it came from. Inactive numbers are deliberately
   * included: `isActive` stops sending, but a customer's message must never be lost.
   */
  private async ingestInbound(
    number: WhatsAppNumber,
    isRetry: boolean,
    inbound: IncomingContent & CustomerIds & { isLate?: true; profileName?: string; username?: string | null },
  ): Promise<void> {
    const { organizationId, id: whatsappNumberId } = number;
    const { waId, userId, isLate, profileName, username, file, remoteFile, ...content } = inbound;

    const { conversation, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId,
      userId,
      profileName,
      username,
    });
    const { message: stored, created: messageCreated } = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId,
      mediaUrl: await this.saveFile(conversation.id, content.waMessageId, file),
      ...content,
    });
    if (messageCreated) await this.numbers.noteInbound(whatsappNumberId, content.timestamp);
    const shared = !waId && !isLate && conversation.numberAskedAt ? sharedNumber(content.metadata) : undefined;
    if (shared && userId) await this.conversations.learnNumber(conversation.id, { waId: shared, userId });
    const message = await this.withEarlyChanges(number, stored);
    const { conversationId } = message; // the chat may just have been joined to another one
    if (remoteFile && !message.mediaUrl && !wasDeleted(message)) await this.fetchLater(message.id, remoteFile);
    if (!messageCreated && !isRetry) return; // the provider sent the event twice

    // A retry can find the conversation already created by a failed attempt, so also treat a
    // conversation holding only this message as new.
    const isNew =
      created ||
      (await this.prisma.message.count({ where: { conversationId }, take: 2 })) === 1;
    if (isNew || (await this.isFirstHere(number, conversationId))) {
      await this.autoAssign(number, conversationId);
    }

    await this.conversations.publish(conversationId, isNew ? 'created' : 'updated');
    this.realtime.emitMessageCreated(organizationId, whatsappNumberId, {
      conversationId,
      message: await this.conversations.messageToDto(message),
    });
    await this.alerts.customerWrote(organizationId, message);
    await this.autoMessages.customerWrote(number, message);
  }

  /**
   * A number used next to the phone app starts with all its older chats, so hardly any chat is ever new.
   * There, a customer's first message since the number was added counts as the start. Not one that was
   * only copied from the phone.
   */
  private async isFirstHere(number: WhatsAppNumber, conversationId: string): Promise<boolean> {
    if (!number.onPhoneApp) return false;
    const received = await this.prisma.message.count({
      where: { conversationId, direction: MessageDirection.INBOUND, importedAt: null, createdAt: { gte: number.createdAt } },
      take: 2,
    });
    return received === 1;
  }

  /** Store a message this number sent from the phone or another linked device. */
  private async ingestSentElsewhere(
    number: WhatsAppNumber,
    isRetry: boolean,
    sent: IncomingContent & CustomerIds,
  ): Promise<void> {
    const { organizationId, id: whatsappNumberId } = number;
    const { waId, userId, file, remoteFile, ...content } = sent;
    const { conversation, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId,
      userId,
    });
    let result = await this.conversations.recordSentElsewhere({
      conversationId: conversation.id,
      organizationId,
      ...content,
      mayBeOurs: number.provider !== WhatsAppProvider.META,
    });
    if (!result && isRetry) {
      const stored = await this.prisma.message.findFirst({
        where: { conversationId: conversation.id, waMessageId: content.waMessageId, mediaUrl: null },
      });
      if (stored && !stored.sentByUserId) result = { message: stored, created: true };
    }
    if (!result) return;
    result.message = await this.withEarlyChanges(number, result.message);
    if (result.created) {
      const mediaUrl = await this.saveFile(conversation.id, content.waMessageId, file);
      if (mediaUrl) await this.conversations.attachMedia(result.message.id, mediaUrl);
      else if (remoteFile && !wasDeleted(result.message)) await this.fetchLater(result.message.id, remoteFile);
      result.message.mediaUrl = mediaUrl ?? null;
    }
    await this.conversations.publish(conversation.id, created ? 'created' : 'updated');
    const payload = {
      conversationId: conversation.id,
      message: await this.conversations.messageToDto(result.message),
    };
    if (result.created) this.realtime.emitMessageCreated(organizationId, whatsappNumberId, payload);
    else this.realtime.emitMessageUpdated(organizationId, whatsappNumberId, payload);
  }

  /** The message with what came before it: a deletion or reactions. Only Meta reports those. */
  private async withEarlyChanges(number: WhatsAppNumber, message: Message): Promise<Message> {
    if (number.provider === WhatsAppProvider.UNOFFICIAL || !message.waMessageId) return message;
    const { waMessageId } = message;
    await this.conversations.applyDeletions(number.id, [waMessageId]);
    await this.conversations.applyEarlyReactions({ whatsappNumberId: number.id, waMessageId });
    return this.prisma.message.findUniqueOrThrow({ where: { id: message.id } });
  }

  /** A file problem must not lose the message, so it is logged and the message goes on without. */
  private async saveFile(
    conversationId: string,
    waMessageId: string,
    file: IncomingContent['file'],
  ): Promise<string | undefined> {
    if (!file) return undefined;
    try {
      return await this.storage.save(conversationId, file.data, file.mimeType, waMessageId);
    } catch (err) {
      this.logger.error(`Could not store media of ${waMessageId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  private async fetchLater(
    messageId: string,
    remoteFile: NonNullable<IncomingContent['remoteFile']>,
  ): Promise<void> {
    await this.mediaQueue.add('download', { messageId, ...remoteFile }, { jobId: `media-${messageId}` });
  }

  /**
   * Round-robin on the first message of a new conversation. A failure is logged, not thrown: the
   * message is already stored, so a job retry would skip it and the live update would be lost too.
   */
  private async autoAssign(number: WhatsAppNumber, conversationId: string): Promise<void> {
    try {
      const userId = await this.assignments.pickRoundRobin(number.organizationId, number.id);
      if (!userId) return;
      await this.prisma.conversationAssignment.createMany({
        data: [{ organizationId: number.organizationId, conversationId, userId, isAutomatic: true }],
        skipDuplicates: true, // someone may have claimed it first
      });
    } catch (err) {
      this.logger.error(`Auto-assign of ${conversationId} failed: ${(err as Error).message}`);
    }
  }

  /**
   * Translate an OpenWA (unofficial gateway) event into our model.
   * Session id === WhatsAppNumber.phoneNumberId (see UnofficialOnboardingService.connect).
   */
  private async processUnofficial(
    job: Extract<WebhookJobData, { kind: 'unofficial' }>,
    isRetry: boolean,
  ): Promise<void> {
    const { event, sessionId, payload } = job;
    if (!['message.received', 'message.sent', 'message.ack', 'session.status'].includes(event)) {
      // Presence, reactions, etc. — not interesting for the inbox day one.
      return;
    }

    const number = await this.prisma.whatsAppNumber.findUnique({ where: { phoneNumberId: sessionId } });
    if (!number) {
      this.logger.warn(`Webhook for unknown phoneNumberId=${sessionId}`);
      return;
    }
    if (!this.mayActFor(number, [WhatsAppProvider.UNOFFICIAL])) return;

    const data = extractUnofficialData(payload);
    if (!data) {
      this.logger.warn(`Unofficial event ${event} has no recognizable data payload`);
      return;
    }

    if (event === 'session.status') {
      if (data.status) await this.unofficial.handleSessionStatus(number, data.status);
      return;
    }

    // Skip groups/status/broadcasts — the inbox is 1:1 today.
    if (data.chatId && (data.chatId.endsWith('@g.us') || data.chatId.includes('@broadcast'))) {
      return;
    }
    if (data.isGroup === true) return;
    if (data.type === 'reaction') return; // not a message; the gateway does not say which one it is about

    if (event === 'message.ack') {
      const mapped = ackStatusMap[data.status ?? ''];
      if (!mapped || !data.waMessageId) return;
      const updated = await this.conversations.updateMessageStatus(
        number.id,
        data.waMessageId,
        mapped,
        mapped === MessageStatus.FAILED ? { reason: NOT_DELIVERED, canRetry: false } : undefined,
      );
      if (updated) await this.announceChange(number, updated);
      return;
    }

    const isIncoming = data.direction === 'incoming' || data.fromMe === false;
    const isSent = event === 'message.sent' || data.direction === 'outgoing' || data.fromMe === true;
    if (!isIncoming && !isSent) return;
    // Someone may have scanned the QR code with another phone. Its private chats are not ours to keep.
    if (!(await this.unofficial.isRightPhone(number))) {
      this.logger.warn(`Dropped ${event} for number ${number.id}: another phone is linked`);
      return;
    }

    // The customer is the sender of incoming messages, and the chat of our own.
    const customerJid = isIncoming ? data.from ?? data.chatId : data.chatId ?? data.to;
    // WhatsApp hides the phone of contacts you don't have saved behind an @lid id. Resolve it to the
    // real MSISDN via the gateway so the number displays correctly AND outbound replies route to a
    // registered recipient (sending to the raw @lid digits is rejected as "not registered").
    let waId: string | undefined;
    if (customerJid && (customerJid.endsWith('@lid') || (isIncoming && data.isLidSender))) {
      waId = await this.resolveLidToPhone(sessionId, customerJid, number.accessToken);
    }
    if (!waId) {
      waId = normalizeWaId(customerJid);
      if (!waId) return;
      // A customer's message is kept even under the hidden id. For our own message that would only
      // create a second, empty-looking chat, so it is kept only when the chat already exists.
      const hidden = customerJid?.endsWith('@lid');
      if (isSent && !isIncoming && hidden && !(await this.hasChat(number.id, waId))) {
        this.logger.warn(`Skipped a sent message on number ${number.id}: its recipient is hidden`);
        return;
      }
    }
    const waMessageId = data.waMessageId ?? data.id;
    if (!waMessageId) return;

    const type = mapUnofficialType(data.type ?? 'text');
    const hasFile = FILE_TYPES.has(type);
    const content: IncomingContent = {
      waMessageId,
      type,
      text: data.body || undefined,
      timestamp: sentAt(data.timestamp),
      metadata: withoutFileData(payload),
      ...(hasFile && data.media?.data
        ? {
            file: {
              data: Buffer.from(data.media.data, 'base64'),
              mimeType: data.media.mimetype ?? 'application/octet-stream',
            },
          }
        : {}),
      ...(hasFile && !data.media?.data
        ? { remoteFile: { mediaId: waMessageId, chatId: data.chatId ?? customerJid } }
        : {}),
      fileName: type === MessageType.DOCUMENT ? cleanFileName(data.media?.filename) : undefined,
    };

    if (isIncoming) {
      await this.ingestInbound(number, isRetry, {
        waId,
        profileName: data.chatName ?? undefined,
        ...content,
      });
      await this.numbers.noteArrival(number.id, receivedAtOf(job));
    } else {
      await this.ingestSentElsewhere(number, isRetry, { waId, ...content });
    }
  }

  private async hasChat(whatsappNumberId: string, waId: string): Promise<boolean> {
    const found = await this.prisma.conversation.findFirst({
      where: { whatsappNumberId, contact: { waId } },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * Resolve an @lid contact id to its real MSISDN via the gateway's best-effort resolver.
   * Returns undefined on any failure so the caller can fall back to the raw id.
   */
  private async resolveLidToPhone(
    sessionId: string,
    lid: string,
    storedToken: string,
  ): Promise<string | undefined> {
    const base = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    if (!base) return undefined;
    const url = `${base}/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(lid)}/phone`;
    try {
      const res = await fetch(url, {
        headers: { 'X-API-Key': this.credentials.decrypt(storedToken) },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.logger.warn(`A hidden phone number was not found: status ${res.status}`);
        return undefined;
      }
      const data = (await res.json()) as { phone?: string | null };
      const phone = data.phone ? data.phone.replace(/\D/g, '') : '';
      return phone || undefined;
    } catch (err) {
      this.logger.warn(`A hidden phone number was not found: ${(err as Error).name}`);
      return undefined;
    }
  }
}

const NOT_DELIVERED =
  'WhatsApp did not deliver this. Check the chat in WhatsApp before sending it again.';

const receivedAtOf = (event: { receivedAt: string }): Date => new Date(Date.parse(event.receivedAt) || Date.now());

/**
 * When a message was sent. Provider times are whole seconds, so within a quick exchange an answer
 * could sort before its question. Recent messages therefore get the time they arrive here; the
 * provider's time matters for events that come late, such as after a lost connection.
 */
function sentAt(unixSeconds: number | undefined): Date {
  const now = Date.now();
  const sent = unixSeconds ? unixSeconds * 1000 : now;
  return new Date(now - sent < 60_000 ? now : sent);
}

/** A message in Meta's format, as we store it. */
const cloudContent = (msg: MetaMessage): IncomingContent => ({
  waMessageId: msg.id,
  ...extractContent(msg),
  timestamp: sentAt(Number(msg.timestamp)),
  metadata: msg as unknown as Prisma.InputJsonValue,
});

interface UnofficialMessageData {
  id?: string;
  waMessageId?: string;
  chatId?: string;
  chatName?: string | null;
  from?: string;
  to?: string;
  body?: string | null;
  type?: string;
  direction?: 'incoming' | 'outgoing';
  fromMe?: boolean;
  isGroup?: boolean;
  status?: string;
  isLidSender?: boolean;
  timestamp?: number; // unix seconds
  media?: { mimetype?: string; filename?: string; data?: string };
}

const FILE_TYPES = new Set<MessageType>([
  MessageType.IMAGE,
  MessageType.VIDEO,
  MessageType.AUDIO,
  MessageType.DOCUMENT,
]);

/** The event as we keep it: without the file, which is stored separately and can be megabytes. */
function withoutFileData(payload: unknown): Prisma.InputJsonValue {
  const root = payload as Record<string, unknown>;
  for (const key of ['data', 'message'] as const) {
    const inner = root[key];
    if (!inner || typeof inner !== 'object') continue;
    return { ...root, [key]: withoutMediaData(inner as Record<string, unknown>) } as Prisma.InputJsonObject;
  }
  return withoutMediaData(root) as Prisma.InputJsonObject;
}

function withoutMediaData(message: Record<string, unknown>): Record<string, unknown> {
  if (!message.media || typeof message.media !== 'object') return message;
  const { data: _data, ...media } = message.media as Record<string, unknown>;
  return { ...message, media };
}

/** OpenWA event envelope is { event, sessionId, data: {...} } but tolerate flat payloads too. */
function extractUnofficialData(payload: unknown): UnofficialMessageData | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const raw =
    (root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null) ??
    (root.message && typeof root.message === 'object'
      ? (root.message as Record<string, unknown>)
      : null) ??
    root;
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
  const nested = (k: string): Record<string, unknown> | undefined => {
    const v = raw[k];
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  };
  const contact = nested('contact');
  const dir = str(raw.direction);
  const media = nested('media');
  return {
    id: str(raw.id),
    waMessageId: str(raw.waMessageId) ?? str(raw.messageId) ?? str(raw.id),
    chatId: str(raw.chatId),
    chatName:
      str(raw.chatName) ??
      str(raw.pushName) ??
      (contact ? str(contact.pushName) ?? str(contact.name) : undefined) ??
      null,
    from: str(raw.from),
    to: str(raw.to),
    body: str(raw.body) ?? str(raw.text) ?? null,
    type: str(raw.type),
    direction: dir === 'incoming' || dir === 'outgoing' ? dir : undefined,
    fromMe: bool(raw.fromMe),
    isGroup: bool(raw.isGroup),
    status: str(raw.status),
    isLidSender: bool(raw.isLidSender),
    timestamp: typeof raw.timestamp === 'number' && raw.timestamp > 0 ? raw.timestamp : undefined,
    media: media && {
      mimetype: str(media.mimetype),
      filename: str(media.filename),
      data: str(media.data),
    },
  };
}

/** `628123456789@c.us` -> `628123456789` */
function normalizeWaId(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  return jid.split('@')[0]?.replace(/\D/g, '') || undefined;
}

function mapUnofficialType(t: string): MessageType {
  switch (t) {
    case 'text':
      return MessageType.TEXT;
    case 'image':
      return MessageType.IMAGE;
    case 'video':
      return MessageType.VIDEO;
    case 'audio':
    case 'voice':
      return MessageType.AUDIO;
    case 'document':
      return MessageType.DOCUMENT;
    case 'location':
      return MessageType.LOCATION;
    default:
      return MessageType.SYSTEM;
  }
}

const ackStatusMap: Record<string, MessageStatus> = {
  sent: MessageStatus.SENT,
  delivered: MessageStatus.DELIVERED,
  read: MessageStatus.READ,
  failed: MessageStatus.FAILED,
};

const statusMap: Record<string, MessageStatus> = {
  sent: MessageStatus.SENT,
  delivered: MessageStatus.DELIVERED,
  read: MessageStatus.READ,
  failed: MessageStatus.FAILED,
};
