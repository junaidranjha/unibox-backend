import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import {
  MessageStatus,
  MessageType,
  Prisma,
  WhatsAppProvider,
  type WhatsAppNumber,
} from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { cleanFileName } from 'src/media/stored-filename';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import {
  QUEUE_NAMES,
  type MediaJobData,
  type WebhookEventData,
  type WebhookJobData,
  type WebhookSource,
} from 'src/queues/queue.constants';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import { explainCloudError } from 'src/whatsapp/send-error';
import type { MetaInboundMessage, MetaWebhookPayload } from 'src/whatsapp/whatsapp.types';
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

@Processor(QUEUE_NAMES.WEBHOOK)
export class WebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhookProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly assignments: AssignmentsService,
    private readonly realtime: RealtimeGateway,
    private readonly config: ConfigService<Env, true>,
    private readonly unofficial: UnofficialOnboardingService,
    private readonly storage: MediaStorageService,
    private readonly credentials: CredentialsService,
    @InjectQueue(QUEUE_NAMES.MEDIA) private readonly mediaQueue: Queue<MediaJobData>,
    private readonly inbox: WebhookInboxService,
  ) {
    super();
  }

  async process(job: Job<WebhookJobData>): Promise<void> {
    if (!('eventId' in job.data)) return this.handle(job.data, job.attemptsMade > 0);

    const { eventId, again } = job.data;
    const event = await this.inbox.load(eventId);
    if (!event) return;
    try {
      await this.handle(event.data, again || job.attemptsMade > 0);
    } catch (err) {
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        // If this fails too, the event is still due, so the next sweep queues it.
        await this.inbox.failed(eventId, event.failures).catch(() => undefined);
      }
      throw err;
    }
    await this.inbox.done(eventId);
  }

  /** An earlier attempt may have stored a message and then failed, so a retry finishes its work. */
  private async handle(event: WebhookEventData, isRetry: boolean): Promise<void> {
    if (event.kind === 'unofficial') {
      await this.processUnofficial(event, isRetry);
      return;
    }

    const payload = event.payload as MetaWebhookPayload;
    if (payload.object !== 'whatsapp_business_account') {
      this.logger.warn(`Unknown webhook object: ${(payload as { object?: string }).object}`);
      return;
    }

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const { value } = change;
        const phoneNumberId = value.metadata?.phone_number_id;
        if (!phoneNumberId) continue;

        const number = await this.findNumber(phoneNumberId, cloudProviders(event.source));
        if (!number) continue;

        for (const msg of value.messages ?? []) {
          await this.ingestInbound(number, isRetry, {
            waId: msg.from,
            profileName: value.contacts?.find((c) => c.wa_id === msg.from)?.profile.name,
            waMessageId: msg.id,
            ...extractContent(msg),
            timestamp: sentAt(Number(msg.timestamp)),
            metadata: msg as unknown as Prisma.InputJsonValue,
          });
        }
        for (const status of value.statuses ?? []) {
          const mapped = statusMap[status.status];
          if (!mapped) continue;
          const updated = await this.conversations.updateMessageStatus(
            number.id,
            status.id,
            mapped,
            mapped === MessageStatus.FAILED
              ? explainCloudError(status.errors?.[0]?.code)
              : undefined,
          );
          if (mapped === MessageStatus.FAILED) {
            const [error] = status.errors ?? [];
            this.logger.warn(`Delivery failed on number ${number.id}: ${error?.code} ${error?.title}`);
          }
          if (updated) {
            this.realtime.emitMessageUpdated(number.organizationId, number.id, {
              conversationId: updated.conversationId,
              message: this.conversations.messageToDto(updated),
            });
          }
        }
      }
    }
  }

  /** Find the number an event is for, ignoring numbers the event's source has no authority over. */
  private async findNumber(
    phoneNumberId: string,
    providers: WhatsAppProvider[],
  ): Promise<WhatsAppNumber | null> {
    const number = await this.prisma.whatsAppNumber.findUnique({ where: { phoneNumberId } });
    if (!number) {
      this.logger.warn(`Webhook for unknown phoneNumberId=${phoneNumberId}`);
      return null;
    }
    if (!providers.includes(number.provider)) {
      this.logger.warn(
        `Dropped webhook for ${number.provider} number ${number.id}: source may only act for ${providers.join(', ')}`,
      );
      return null;
    }
    return number;
  }

  /**
   * Store one inbound message, whichever provider it came from. Inactive numbers are deliberately
   * included: `isActive` stops sending, but a customer's message must never be lost.
   */
  private async ingestInbound(
    number: WhatsAppNumber,
    isRetry: boolean,
    inbound: IncomingContent & { waId: string; profileName?: string },
  ): Promise<void> {
    const { organizationId, id: whatsappNumberId } = number;
    const { waId, profileName, file, remoteFile, ...content } = inbound;

    const { conversation, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId,
      profileName,
    });
    const { message, created: messageCreated } = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId,
      mediaUrl: await this.saveFile(conversation.id, content.waMessageId, file),
      ...content,
    });
    if (remoteFile && !message.mediaUrl) await this.fetchLater(message.id, remoteFile);
    if (!messageCreated && !isRetry) return; // the provider sent the event twice

    // A retry can find the conversation already created by a failed attempt, so also treat a
    // conversation holding only this message as new.
    const isNew =
      created ||
      (await this.prisma.message.count({ where: { conversationId: conversation.id }, take: 2 })) === 1;
    if (isNew) await this.autoAssign(number, conversation.id);

    await this.conversations.publish(conversation.id, isNew ? 'created' : 'updated');
    this.realtime.emitMessageCreated(organizationId, whatsappNumberId, {
      conversationId: conversation.id,
      message: this.conversations.messageToDto(message),
    });
  }

  /** Store a message this number sent from the phone or another linked device. */
  private async ingestSentElsewhere(
    number: WhatsAppNumber,
    isRetry: boolean,
    sent: IncomingContent & { waId: string },
  ): Promise<void> {
    const { organizationId, id: whatsappNumberId } = number;
    const { waId, file, remoteFile, ...content } = sent;
    const { conversation, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId,
    });
    let result = await this.conversations.recordSentElsewhere({
      conversationId: conversation.id,
      organizationId,
      ...content,
    });
    if (!result && isRetry) {
      const stored = await this.prisma.message.findFirst({
        where: { conversationId: conversation.id, waMessageId: content.waMessageId, mediaUrl: null },
      });
      if (stored && !stored.sentByUserId) result = { message: stored, created: true };
    }
    if (!result) return;
    if (result.created) {
      const mediaUrl = await this.saveFile(conversation.id, content.waMessageId, file);
      if (mediaUrl) await this.conversations.attachMedia(result.message.id, mediaUrl);
      else if (remoteFile) await this.fetchLater(result.message.id, remoteFile);
      result.message.mediaUrl = mediaUrl ?? null;
    }
    await this.conversations.publish(conversation.id, created ? 'created' : 'updated');
    const payload = {
      conversationId: conversation.id,
      message: this.conversations.messageToDto(result.message),
    };
    if (result.created) this.realtime.emitMessageCreated(organizationId, whatsappNumberId, payload);
    else this.realtime.emitMessageUpdated(organizationId, whatsappNumberId, payload);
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
        data: [{ organizationId: number.organizationId, conversationId, userId }],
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

    const number = await this.findNumber(sessionId, [WhatsAppProvider.UNOFFICIAL]);
    if (!number) return;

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

    if (event === 'message.ack') {
      const mapped = ackStatusMap[data.status ?? ''];
      if (!mapped || !data.waMessageId) return;
      const updated = await this.conversations.updateMessageStatus(
        number.id,
        data.waMessageId,
        mapped,
        mapped === MessageStatus.FAILED ? { reason: NOT_DELIVERED, canRetry: false } : undefined,
      );
      if (updated) {
        this.realtime.emitMessageUpdated(number.organizationId, number.id, {
          conversationId: updated.conversationId,
          message: this.conversations.messageToDto(updated),
        });
      }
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
        this.logger.warn(`LID resolve ${lid} failed: ${res.status}`);
        return undefined;
      }
      const data = (await res.json()) as { phone?: string | null };
      const phone = data.phone ? data.phone.replace(/\D/g, '') : '';
      return phone || undefined;
    } catch (err) {
      this.logger.warn(`LID resolve ${lid} errored: ${(err as Error).message}`);
      return undefined;
    }
  }
}

const NOT_DELIVERED =
  'WhatsApp did not deliver this. Check the chat in WhatsApp before sending it again.';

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

/** Providers a request authenticated on the shared Meta / 360dialog route may act for. */
function cloudProviders(source: WebhookSource | undefined): WhatsAppProvider[] {
  switch (source) {
    case 'META':
      return [WhatsAppProvider.META];
    case 'THREESIXTYDIALOG':
      return [WhatsAppProvider.THREESIXTYDIALOG];
    default:
      return [WhatsAppProvider.META, WhatsAppProvider.THREESIXTYDIALOG];
  }
}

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

function extractContent(
  msg: MetaInboundMessage,
): Pick<IncomingContent, 'type' | 'text' | 'fileName' | 'remoteFile'> {
  const from = (media: { id: string } | undefined): Pick<IncomingContent, 'remoteFile'> =>
    media?.id ? { remoteFile: { mediaId: media.id } } : {};
  switch (msg.type) {
    case 'text':
      return { type: MessageType.TEXT, text: msg.text?.body };
    case 'image':
      return { type: MessageType.IMAGE, text: msg.image?.caption, ...from(msg.image) };
    case 'video':
      return { type: MessageType.VIDEO, text: msg.video?.caption, ...from(msg.video) };
    case 'audio':
      return { type: MessageType.AUDIO, ...from(msg.audio) };
    case 'document':
      return {
        type: MessageType.DOCUMENT,
        text: msg.document?.caption,
        fileName: cleanFileName(msg.document?.filename),
        ...from(msg.document),
      };
    case 'location':
      return { type: MessageType.LOCATION, text: msg.location?.name ?? msg.location?.address };
    default:
      return { type: MessageType.SYSTEM };
  }
}
