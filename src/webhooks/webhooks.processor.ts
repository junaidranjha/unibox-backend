import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import {
  MessageStatus,
  MessageType,
  Prisma,
  WhatsAppProvider,
  type WhatsAppNumber,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES, type WebhookJobData, type WebhookSource } from 'src/queues/queue.constants';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import type { MetaInboundMessage, MetaWebhookPayload } from 'src/whatsapp/whatsapp.types';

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
  ) {
    super();
  }

  async process(job: Job<WebhookJobData>): Promise<void> {
    if (job.data.kind === 'unofficial') {
      await this.processUnofficial(job.data);
      return;
    }

    const payload = job.data.payload as MetaWebhookPayload;
    if (payload.object !== 'whatsapp_business_account') {
      this.logger.warn(`Unknown webhook object: ${(payload as { object?: string }).object}`);
      return;
    }

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const { value } = change;
        const phoneNumberId = value.metadata?.phone_number_id;
        if (!phoneNumberId) continue;

        const number = await this.findNumber(phoneNumberId, cloudProviders(job.data.source));
        if (!number) continue;

        for (const msg of value.messages ?? []) {
          await this.ingestInbound(number, {
            waId: msg.from,
            profileName: value.contacts?.find((c) => c.wa_id === msg.from)?.profile.name,
            waMessageId: msg.id,
            ...extractContent(msg),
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
          );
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
    inbound: {
      waId: string;
      profileName?: string;
      waMessageId: string;
      type: MessageType;
      text?: string;
      mediaUrl?: string;
      metadata: Prisma.InputJsonValue;
    },
  ): Promise<void> {
    const { organizationId, id: whatsappNumberId } = number;
    const { waId, profileName, ...content } = inbound;

    const { conversation, contact, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId,
      profileName,
    });
    const { message, created: messageCreated } = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId,
      ...content,
    });
    if (!messageCreated) return; // redelivery

    // A retry can find the conversation already created by a failed attempt, so also treat a
    // conversation holding only this message as new.
    const isNew =
      created ||
      (await this.prisma.message.count({ where: { conversationId: conversation.id }, take: 2 })) === 1;
    if (isNew) await this.autoAssign(number, conversation.id);

    const convFull = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    const convDto = this.conversations.toDto(convFull, contact, convFull.assignment);

    if (isNew) {
      this.realtime.emitConversationCreated(organizationId, convDto);
    } else {
      this.realtime.emitConversationUpdated(organizationId, whatsappNumberId, convDto);
    }
    this.realtime.emitMessageCreated(organizationId, whatsappNumberId, {
      conversationId: conversation.id,
      message: this.conversations.messageToDto(message),
    });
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
      );
      if (updated) {
        this.realtime.emitMessageUpdated(number.organizationId, number.id, {
          conversationId: updated.conversationId,
          message: this.conversations.messageToDto(updated),
        });
      }
      return;
    }

    // Only inbound messages create conversations. Outbound (from this number) is already recorded
    // by the send path; we drop the mirrored event to avoid a duplicate.
    const isIncoming = data.direction === 'incoming' || data.fromMe === false;
    if (!isIncoming) return;

    const senderJid = data.from ?? data.chatId;
    // WhatsApp hides the phone of contacts you don't have saved behind an @lid id. Resolve it to the
    // real MSISDN via the gateway so the number displays correctly AND outbound replies route to a
    // registered recipient (sending to the raw @lid digits is rejected as "not registered").
    let waId: string | undefined;
    if (senderJid && (senderJid.endsWith('@lid') || data.isLidSender)) {
      waId = await this.resolveLidToPhone(sessionId, senderJid, number.accessToken);
    }
    waId = waId ?? normalizeWaId(senderJid);
    if (!waId) return;
    const waMessageId = data.waMessageId ?? data.id;
    if (!waMessageId) return;

    await this.ingestInbound(number, {
      waId,
      profileName: data.chatName ?? undefined,
      waMessageId,
      type: mapUnofficialType(data.type ?? 'text'),
      text: data.body ?? undefined,
      metadata: payload as Prisma.InputJsonValue,
    });
  }

  /**
   * Resolve an @lid contact id to its real MSISDN via the gateway's best-effort resolver.
   * Returns undefined on any failure so the caller can fall back to the raw id.
   */
  private async resolveLidToPhone(
    sessionId: string,
    lid: string,
    apiKey: string,
  ): Promise<string | undefined> {
    const base = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    if (!base) return undefined;
    const url = `${base}/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(lid)}/phone`;
    try {
      const res = await fetch(url, {
        headers: { 'X-API-Key': apiKey },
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

function extractContent(msg: MetaInboundMessage): {
  type: MessageType;
  text?: string;
  mediaUrl?: string;
} {
  switch (msg.type) {
    case 'text':
      return { type: MessageType.TEXT, text: msg.text?.body };
    case 'image':
      return { type: MessageType.IMAGE, text: msg.image?.caption };
    case 'video':
      return { type: MessageType.VIDEO, text: msg.video?.caption };
    case 'audio':
      return { type: MessageType.AUDIO };
    case 'document':
      return { type: MessageType.DOCUMENT, text: msg.document?.filename };
    case 'location':
      return { type: MessageType.LOCATION, text: msg.location?.name ?? msg.location?.address };
    default:
      return { type: MessageType.SYSTEM };
  }
}
