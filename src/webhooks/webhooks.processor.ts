import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, type Job } from 'bullmq';
import {
  MessageStatus,
  MessageType,
  Prisma,
  WhatsAppHistoryBackfillStatus,
  WhatsAppSessionStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import {
  QUEUE_NAMES,
  type HistorySyncJobData,
  type WebhookJobData,
} from 'src/queues/queue.constants';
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
    @InjectQueue(QUEUE_NAMES.HISTORY_SYNC) private readonly historyQueue: Queue<HistorySyncJobData>,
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

        const number = await this.prisma.whatsAppNumber.findUnique({
          where: { phoneNumberId },
        });
        if (!number) {
          this.logger.warn(`Received message for unknown phone_number_id=${phoneNumberId}`);
          continue;
        }

        for (const msg of value.messages ?? []) {
          await this.handleInbound(number.organizationId, number.id, value.contacts, msg);
        }
        for (const status of value.statuses ?? []) {
          const mapped = statusMap[status.status];
          if (!mapped) continue;
          const updated = await this.conversations.updateMessageStatus(status.id, mapped);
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

  private async handleInbound(
    organizationId: string,
    whatsappNumberId: string,
    contacts: MetaWebhookPayload['entry'][number]['changes'][number]['value']['contacts'],
    msg: MetaInboundMessage,
  ): Promise<void> {
    const profileName = contacts?.find((c) => c.wa_id === msg.from)?.profile.name;

    const { conversation, contact, created } = await this.conversations.upsertFromInbound({
      organizationId,
      whatsappNumberId,
      waId: msg.from,
      profileName,
    });

    const { type, text, mediaUrl } = extractContent(msg);
    const message = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId,
      waMessageId: msg.id,
      type,
      text,
      mediaUrl,
      metadata: msg as unknown as Prisma.InputJsonValue,
    });

    // Round-robin auto-assign on first message of a brand new conversation.
    if (created) {
      const userId = await this.assignments.pickRoundRobin(organizationId, whatsappNumberId);
      if (userId) {
        await this.prisma.conversationAssignment.create({
          data: { organizationId, conversationId: conversation.id, userId },
        });
      }
    }

    const convFull = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    const convDto = this.conversations.toDto(convFull, contact, convFull.assignment);

    if (created) {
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
   * Translate an OpenWA (unofficial gateway) event into our model.
   * Session id === WhatsAppNumber.phoneNumberId (see UnofficialOnboardingService.connect).
   */
  private async processUnofficial(
    job: Extract<WebhookJobData, { kind: 'unofficial' }>,
  ): Promise<void> {
    const { event, sessionId, payload } = job;

    // Session-lifecycle events are the source of truth for sessionStatus — handle them before
    // the message dispatch, because a session.status=ready event is also the Chapter 9
    // backfill trigger and must run exactly once per link.
    if (event === 'session.status' || event === 'session.restriction') {
      await this.handleSessionLifecycle(event, sessionId, payload);
      return;
    }

    if (!['message.received', 'message.sent', 'message.ack'].includes(event)) {
      // Session/status/presence/etc. — not interesting for the inbox day one.
      return;
    }

    const number = await this.prisma.whatsAppNumber.findUnique({
      where: { phoneNumberId: sessionId },
    });
    if (!number) {
      this.logger.warn(`Unofficial event ${event} for unknown session ${sessionId}`);
      return;
    }

    const data = extractUnofficialData(payload);
    if (!data) {
      this.logger.warn(`Unofficial event ${event} has no recognizable data payload`);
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
      const updated = await this.conversations.updateMessageStatus(data.waMessageId, mapped);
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

    const { conversation, contact, created } = await this.conversations.upsertFromInbound({
      organizationId: number.organizationId,
      whatsappNumberId: number.id,
      waId,
      profileName: data.chatName ?? undefined,
    });

    const message = await this.conversations.recordInboundMessage({
      conversationId: conversation.id,
      organizationId: number.organizationId,
      waMessageId,
      type: mapUnofficialType(data.type ?? 'text'),
      text: data.body ?? undefined,
      metadata: payload as Prisma.InputJsonValue,
    });

    if (created) {
      const userId = await this.assignments.pickRoundRobin(number.organizationId, number.id);
      if (userId) {
        await this.prisma.conversationAssignment.create({
          data: {
            organizationId: number.organizationId,
            conversationId: conversation.id,
            userId,
          },
        });
      }
    }

    const convFull = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    const convDto = this.conversations.toDto(convFull, contact, convFull.assignment);

    if (created) {
      this.realtime.emitConversationCreated(number.organizationId, convDto);
    } else {
      this.realtime.emitConversationUpdated(number.organizationId, number.id, convDto);
    }
    this.realtime.emitMessageCreated(number.organizationId, number.id, {
      conversationId: conversation.id,
      message: this.conversations.messageToDto(message),
    });
  }

  /**
   * Chapter 7 / completion-plan P0-1: route session-lifecycle events to `sessionStatus`, mirror
   * `isActive` for back-compat, and, on first `ready`, enqueue the Chapter 9 historical backfill
   * exactly once (`historyBackfillStatus = NOT_STARTED` is the idempotency gate).
   */
  private async handleSessionLifecycle(
    event: 'session.status' | 'session.restriction',
    sessionId: string,
    payload: unknown,
  ): Promise<void> {
    const number = await this.prisma.whatsAppNumber.findUnique({
      where: { phoneNumberId: sessionId },
    });
    if (!number) {
      this.logger.warn(`Session-lifecycle ${event} for unknown session ${sessionId}`);
      return;
    }

    const data = extractUnofficialData(payload) ?? {};

    let nextStatus: WhatsAppSessionStatus | null = null;
    let nextDetail: string | null = null;

    if (event === 'session.status') {
      // Map the gateway's status vocabulary onto our enum. Unmapped values (e.g. 'initializing',
      // 'authenticating', 'qr_ready') stay at LINKING, which is the correct pre-ready state.
      switch (data.status) {
        case 'ready':
          nextStatus = WhatsAppSessionStatus.READY;
          break;
        case 'disconnected':
          nextStatus = WhatsAppSessionStatus.DISCONNECTED;
          break;
        case 'authenticated_logout':
        case 'logged_out':
          nextStatus = WhatsAppSessionStatus.LOGGED_OUT;
          break;
        case 'failed':
          nextStatus = WhatsAppSessionStatus.FAILED;
          break;
        case 'qr_ready':
        case 'authenticating':
        case 'initializing':
          nextStatus = WhatsAppSessionStatus.LINKING;
          break;
        default:
          // Unknown status — do not write.
          this.logger.debug(`Ignoring session.status=${data.status} for ${sessionId}`);
          return;
      }
    } else {
      // session.restriction — surface kind + code verbatim per Chapter 7 req 2. A null kind means
      // the restriction cleared; only READY (via a subsequent session.status) clears sessionStatus.
      if (!data.kind) {
        this.logger.debug(`Restriction cleared for ${sessionId}; waiting for session.status=ready`);
        return;
      }
      nextStatus = WhatsAppSessionStatus.RESTRICTED;
      nextDetail = `${data.kind}${data.code ? `:${data.code}` : ''}`;
    }

    // Idempotency: only write when something actually changed. Avoids a storm of socket events
    // when the gateway heartbeat re-emits the same status repeatedly.
    if (number.sessionStatus === nextStatus && number.sessionStatusDetail === nextDetail) return;

    const updated = await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: {
        sessionStatus: nextStatus,
        sessionStatusDetail: nextDetail,
        sessionStatusUpdatedAt: new Date(),
        // Mirror to the legacy boolean for back-compat with any consumer still reading it.
        isActive: nextStatus === WhatsAppSessionStatus.READY,
      },
    });

    this.logger.log(
      `session ${sessionId} (${updated.id}) ${number.sessionStatus} -> ${nextStatus}${nextDetail ? ` (${nextDetail})` : ''}`,
    );
    this.realtime.emitWhatsAppNumberUpdated(updated.organizationId, {
      numberId: updated.id,
      sessionStatus: updated.sessionStatus,
      sessionStatusDetail: updated.sessionStatusDetail,
      isActive: updated.isActive,
    });

    // Chapter 9 req 1: first READY transition arms a one-shot historical backfill. Subsequent
    // re-links do not retrigger (NOT_STARTED is the only gate that enqueues).
    if (
      nextStatus === WhatsAppSessionStatus.READY &&
      updated.provider === 'UNOFFICIAL' &&
      updated.historyBackfillStatus === WhatsAppHistoryBackfillStatus.NOT_STARTED &&
      this.config.get('UNOFFICIAL_HISTORY_SYNC_ENABLED', { infer: true })
    ) {
      await this.prisma.whatsAppNumber.update({
        where: { id: updated.id },
        data: { historyBackfillStatus: WhatsAppHistoryBackfillStatus.PENDING },
      });
      await this.historyQueue.add(
        'backfill',
        { numberId: updated.id, organizationId: updated.organizationId, trigger: 'trigger_ready' },
        { jobId: `history-sync:${updated.id}` }, // dedupes retries from webhook storms
      );
      this.logger.log(`Enqueued history backfill for ${updated.id}`);
      this.realtime.emitWhatsAppNumberUpdated(updated.organizationId, {
        numberId: updated.id,
        historyBackfillStatus: 'PENDING',
      });
    }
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
  /** session.restriction: restriction kind (e.g. "reachout_timelock", "tos_block"). */
  kind?: string;
  /** session.restriction: provider-verbatim code. */
  code?: string;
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
    kind: str(raw.kind),
    code: str(raw.code),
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
