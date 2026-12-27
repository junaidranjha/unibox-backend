import { InjectQueue, Processor } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { MessageDirection, MessageStatus, MessageType, WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { isKnown } from 'src/conversations/customer-identity';
import { ImportedChatsService, type HistoricalMessage, type ImportedChat } from 'src/conversations/imported-chats.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES, type MediaJobData, type WebhookEventData } from 'src/queues/queue.constants';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { LAST_SECOND, MAX_PUBLISHED, PhoneImportService } from 'src/whatsapp-numbers/phone-import.service';
import type { MetaHistoryChunk, MetaMessage, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';
import { cloudChanges, cloudProviders, digitsOf, extractContent, listOf, reactionOf, usernameOf } from './cloud-events';
import { SavedEventWorker, type Rest } from './saved-event.worker';
import { WebhookInboxService } from './webhook-inbox.service';

/** Meta's code for "the customer chose not to share older chats". */
const DECLINED = 2593109;
/** Jobs without a priority go first, so files of older messages never delay those of new ones. */
const OLD_FILE_PRIORITY = 10;

type OldMessage = HistoricalMessage & { mediaId?: string };

/**
 * Copies names and older chats from the phone of a number used next to the WhatsApp Business app. Formats:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/history and
 * .../webhooks/reference/smb_app_state_sync
 *
 * A queue of its own, one event at a time: importing thousands of messages must never delay live ones.
 * Pieces come in any order and more than once.
 */
@Processor(QUEUE_NAMES.HISTORY, { concurrency: 1 })
export class HistoryProcessor extends SavedEventWorker {
  constructor(
    protected readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly importedChats: ImportedChatsService,
    private readonly realtime: RealtimeGateway,
    private readonly imports: PhoneImportService,
    private readonly phoneApp: PhoneAppService,
    @InjectQueue(QUEUE_NAMES.MEDIA) private readonly mediaQueue: Queue<MediaJobData>,
    protected readonly inbox: WebhookInboxService,
    private readonly config: ConfigService<Env, true>,
  ) {
    super();
  }

  protected async handle(event: WebhookEventData): Promise<Rest | void> {
    if (event.kind === 'unofficial') return;
    const receivedAt = new Date(Date.parse(event.receivedAt) || Date.now());
    const changes = cloudChanges(event.payload) ?? [];
    const providers = cloudProviders(event.source).filter((p) => p === WhatsAppProvider.META);
    const { numbers, unknown } = await this.numbersOf(changes, event.source, providers);
    for (const { value } of changes) {
      const number = numbers.get(value.metadata?.phone_number_id ?? '');
      // Disconnected here: what is still on its way is no longer wanted.
      if (!number?.onPhoneApp || this.phoneApp.isUnwanted(number, Date.now() / 1000)) continue;

      if (value.state_sync) await this.imports.applyContacts(number, listOf(value.state_sync));
      for (const chunk of listOf(value.history)) if (chunk) await this.importChunk(number, value, chunk, receivedAt);
      // Photos and files of the last 14 days come separately. Meta's pages disagree on the name.
      for (const msg of [...listOf(value.messages), ...listOf(value.message_echoes)]) {
        await this.importFile(number, value, msg);
      }
    }
    return { unknownNumbers: unknown };
  }

  private async importChunk(
    number: WhatsAppNumber,
    value: MetaWebhookValue,
    chunk: MetaHistoryChunk,
    receivedAt: Date,
  ): Promise<void> {
    if (chunk.errors?.length) {
      const codes = chunk.errors.map((e) => e.code);
      this.logger.warn(`No older chats for number ${number.id}: ${codes.join(', ')}`);
      if (codes.includes(DECLINED)) await this.imports.recordDeclined(number);
      return;
    }
    const own = ownPhone(number, value);
    const chats: ImportedChat<OldMessage>[] = [];
    const reactions: MetaMessage[] = [];
    let skipped = 0;
    for (const thread of listOf(chunk.threads)) {
      const waId = digitsOf(thread?.id) || digitsOf(thread?.context?.wa_id);
      if (waId === own) continue; // notes to ourselves
      const sent = oldestFirst(listOf(thread?.messages));
      reactions.push(...sent.filter(isReaction));
      const all = sent.filter((m) => !isReaction(m));
      const userId = thread?.context?.user_id;
      const isShown = !!waId || (!!userId && (await this.isShown(number, userId)));
      const messages = isShown ? all.flatMap((m) => toHistorical(m, own) ?? []) : [];
      skipped += all.length - messages.length;
      const username = userId ? usernameOf(thread.context) : undefined;
      if (messages.length > 0) chats.push({ waId, userId, username, messages });
    }
    skipped += await this.store(number, chats);
    for (const msg of reactions) await this.react(number, msg, own, receivedAt);
    await this.imports.recordHistory(number, {
      key: pieceKey(chunk),
      skipped,
      progress: Number(chunk.metadata?.progress) || 0,
    });
  }

  /** Without a phone number. As for live messages: see customerOf in the webhooks processor. */
  private async isShown(number: WhatsAppNumber, userId: string): Promise<boolean> {
    return this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true }) || isKnown(this.prisma, number.organizationId, userId);
  }

  /** Not a message of its own. The message it is about can be in a piece that comes later. */
  private async react(number: WhatsAppNumber, msg: MetaMessage, own: string, receivedAt: Date): Promise<void> {
    const reaction = reactionOf(msg, receivedAt);
    if (!reaction) return;
    const { messageId, ...change } = reaction;
    const from = digitsOf(msg.from) === own ? 'own' : 'customer';
    await this.conversations.setReaction(number, messageId, { from, ...change });
  }

  /** Returns how many messages could not be stored. */
  private async store(number: WhatsAppNumber, chats: ImportedChat<OldMessage>[]): Promise<number> {
    if (chats.length === 0) return 0;
    const withoutFiles = chats.map((chat) => ({
      ...chat,
      messages: chat.messages.map(({ mediaId: _, ...m }) => m),
    }));
    const { changed, unreadable } = await this.importedChats.store(
      number,
      withoutFiles,
      await this.imports.missedMessages(number),
    );
    await this.fetchFiles(number, chats.flatMap((c) => c.messages));
    // With more, the app loads its lists again after the event about the number.
    if (changed.length <= MAX_PUBLISHED) for (const id of changed) await this.conversations.publish(id);
    return unreadable;
  }

  /** Usually fills in a placeholder. If it comes first, the placeholder is skipped as a duplicate. */
  private async importFile(number: WhatsAppNumber, value: MetaWebhookValue, msg: MetaMessage): Promise<void> {
    if (isReaction(msg)) return;
    const own = ownPhone(number, value);
    const file = toHistorical(msg, own);
    if (!file) return;
    const { mediaId, ...message } = file;
    const completed = await this.conversations.completePlaceholder(number.id, message);
    if (completed) {
      await this.fetchLater(completed.id, mediaId);
      this.realtime.emitMessageUpdated(number.organizationId, number.id, {
        conversationId: completed.conversationId,
        message: await this.conversations.messageToDto(completed),
      });
      await this.conversations.publish(completed.conversationId);
      return;
    }
    const isSent = message.direction === MessageDirection.OUTBOUND;
    const waId = digitsOf(isSent ? msg.to : msg.from);
    const userId = isSent ? msg.to_user_id : msg.from_user_id;
    if (waId === own || !(waId || (userId && (await this.isShown(number, userId))))) return;
    await this.store(number, [{ waId, userId, messages: [file] }]);
  }

  /** Looks up what is stored without its file, so that a repeat also fetches what an earlier try did not. */
  private async fetchFiles(number: WhatsAppNumber, messages: OldMessage[]): Promise<void> {
    const mediaIds = new Map(messages.flatMap((m) => (m.mediaId ? [[m.waMessageId, m.mediaId] as const] : [])));
    if (mediaIds.size === 0) return;
    const missing = await this.prisma.message.findMany({
      where: {
        conversation: { whatsappNumberId: number.id },
        waMessageId: { in: [...mediaIds.keys()] },
        mediaUrl: null,
        type: { not: MessageType.SYSTEM }, // deleted
      },
      select: { id: true, waMessageId: true },
    });
    for (const { id, waMessageId } of missing) await this.fetchLater(id, mediaIds.get(waMessageId!));
  }

  private async fetchLater(messageId: string, mediaId: string | undefined): Promise<void> {
    if (!mediaId) return;
    await this.mediaQueue.add(
      'download',
      { messageId, mediaId },
      { jobId: `media-${messageId}`, priority: OLD_FILE_PRIORITY },
    );
  }
}

const isReaction = (m: MetaMessage | null | undefined): boolean => m?.type === 'reaction';

const ownPhone = (number: WhatsAppNumber, value: MetaWebhookValue): string =>
  digitsOf(value.metadata?.display_phone_number) || digitsOf(number.displayPhone);

/** Times are whole seconds, so messages of the same second keep the order Meta sent them in. */
function oldestFirst(messages: MetaMessage[]): MetaMessage[] {
  const time = (m: MetaMessage | null | undefined): number => Number(m?.timestamp) || 0;
  const newestFirst = time(messages[0]) > time(messages[messages.length - 1]);
  return (newestFirst ? [...messages].reverse() : [...messages]).sort((a, b) => time(a) - time(b));
}

/** Null for something that cannot be shown: malformed, or without an id or time. */
function toHistorical(msg: MetaMessage, own: string): OldMessage | null {
  try {
    return readMessage(msg, own);
  } catch {
    return null;
  }
}

function readMessage(msg: MetaMessage, own: string): OldMessage | null {
  const seconds = Number(msg.timestamp);
  if (!msg.id || typeof msg.id !== 'string' || !(seconds > 0 && seconds < LAST_SECOND)) return null;
  const { remoteFile, ...content } = extractContent(msg);
  if (typeof (content.text ?? '') !== 'string') return null;
  const direction = digitsOf(msg.from) === own ? MessageDirection.OUTBOUND : MessageDirection.INBOUND;
  const status = direction === MessageDirection.INBOUND ? MessageStatus.DELIVERED : sentStatus(msg);
  return {
    waMessageId: msg.id,
    direction,
    ...content,
    status,
    ...(status === MessageStatus.FAILED ? { errorMessage: 'WhatsApp on the phone could not send this.' } : {}),
    timestamp: new Date(seconds * 1000),
    // Text is kept once, in its own column. Other types need the details to say what they are.
    metadata: content.type === MessageType.TEXT ? undefined : (msg as unknown as Prisma.InputJsonValue),
    mediaId: remoteFile?.mediaId,
  };
}

/** The same for a piece that Meta sends again. */
function pieceKey(chunk: MetaHistoryChunk): string {
  const { phase, chunk_order } = chunk.metadata ?? {};
  if (phase !== undefined && chunk_order !== undefined) return `${phase}:${chunk_order}`;
  return createHash('sha256').update(JSON.stringify(chunk)).digest('hex').slice(0, 16);
}

function sentStatus(msg: MetaMessage): MessageStatus {
  switch (msg.history_context?.status?.toLowerCase()) {
    case 'read':
    case 'played':
      return MessageStatus.READ;
    case 'delivered':
      return MessageStatus.DELIVERED;
    case 'error':
      return MessageStatus.FAILED;
    default:
      return MessageStatus.SENT; // also "pending": the phone sends it, so it must not look stuck here
  }
}
