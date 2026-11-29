import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import {
  MessageDirection,
  MessageType,
  Prisma,
  WhatsAppHistoryBackfillStatus,
  WhatsAppProvider,
  WhatsAppSessionStatus,
  type WhatsAppNumber,
} from '@prisma/client';
import { ConversationsService, type HistoricalMessageInput } from 'src/conversations/conversations.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES, type HistorySyncJobData } from 'src/queues/queue.constants';
import type { HistoryStatusDto } from './dto/whatsapp-number.dto';

/**
 * OpenWA ChatSummary — bare entries in the array returned by
 *   GET /api/sessions/:sessionId/chats?limit=N&offset=N
 * (See openwa/src/engine/interfaces/whatsapp-engine.interface.ts :: ChatSummary.)
 */
interface GatewayChat {
  id: string;
  name: string;
  phone?: string;
  isGroup: boolean;
  kind?: string;
  unreadCount?: number;
  timestamp?: number;
  lastMessage?: string | null;
  lastMessageType?: string | null;
}

/**
 * OpenWA ChatHistoryMessageDto — bare entries in the array returned by
 *   GET /api/sessions/:sessionId/messages/:chatId/history?limit=N&deep=true
 * (See openwa/src/modules/message/dto/message-responses.dto.ts :: ChatHistoryMessageDto.)
 * Timestamps are UNIX SECONDS.
 */
interface GatewayHistoryMessage {
  id: string;
  from?: string;
  to?: string;
  chatId?: string;
  body?: string;
  type?: string;
  timestamp: number;
  fromMe?: boolean;
  isGroup?: boolean;
  kind?: string;
  author?: string;
  isLidSender?: boolean;
  senderPhone?: string | null;
}

/**
 * Chapter 9 orchestrator. Pulls chats from the gateway, drains their history, and hands each chat's
 * batch to ConversationsService.importHistoricalMessages. Owns the RUNNING→COMPLETE|FAILED|CANCELLED
 * transition and fires the per-chat `whatsappNumber.historyProgress` socket event.
 */
@Injectable()
export class HistorySyncService {
  private readonly logger = new Logger(HistorySyncService.name);

  /** OpenWA chat-list page size; service cap is 1000. */
  private static readonly CHATS_PAGE_SIZE = 1000;
  /** OpenWA history endpoint cap: 100 default, 2000 with `deep=true`. */
  private static readonly HISTORY_MAX_PER_CHAT = 2000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly realtime: RealtimeGateway,
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_NAMES.HISTORY_SYNC) private readonly queue: Queue<HistorySyncJobData>,
  ) {}

  // ---------- Controller-side helpers ----------

  async getStatus(organizationId: string, numberId: string): Promise<HistoryStatusDto> {
    const number = await this.loadOrThrow(organizationId, numberId);
    return {
      numberId: number.id,
      status: number.historyBackfillStatus,
      chatsTotal: number.historyBackfillChatsTotal,
      chatsDone: number.historyBackfillChatsDone,
      messagesImported: number.historyBackfillMessagesImported,
      startedAt: number.historyBackfillStartedAt,
      completedAt: number.historyBackfillCompletedAt,
      error: number.historyBackfillError,
      cancelRequested: number.historyBackfillCancelRequested,
    };
  }

  async rearm(organizationId: string, numberId: string): Promise<HistoryStatusDto> {
    const number = await this.loadOrThrow(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL) {
      throw new BadRequestException('History sync is only available for UNOFFICIAL numbers');
    }
    if (number.sessionStatus !== WhatsAppSessionStatus.READY) {
      throw new BadRequestException(
        `Number must be READY to sync; current sessionStatus=${number.sessionStatus}`,
      );
    }
    const allowedToRearm: WhatsAppHistoryBackfillStatus[] = [
      WhatsAppHistoryBackfillStatus.NOT_STARTED,
      WhatsAppHistoryBackfillStatus.FAILED,
      WhatsAppHistoryBackfillStatus.CANCELLED,
    ];
    if (!allowedToRearm.includes(number.historyBackfillStatus)) {
      throw new ConflictException(
        `History sync is ${number.historyBackfillStatus}; cannot re-arm. Wait for completion or contact support to force-reset.`,
      );
    }

    await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: {
        historyBackfillStatus: WhatsAppHistoryBackfillStatus.PENDING,
        historyBackfillError: null,
        historyBackfillCancelRequested: false,
      },
    });
    await this.queue.add(
      'backfill',
      { numberId: number.id, organizationId: number.organizationId, trigger: 'manual' },
      { jobId: `history-sync:${number.id}:${Date.now()}` },
    );
    this.realtime.emitWhatsAppNumberUpdated(organizationId, {
      numberId: number.id,
      historyBackfillStatus: 'PENDING',
    });
    return this.getStatus(organizationId, numberId);
  }

  async requestCancel(organizationId: string, numberId: string): Promise<HistoryStatusDto> {
    const number = await this.loadOrThrow(organizationId, numberId);
    const activelyRunning: WhatsAppHistoryBackfillStatus[] = [
      WhatsAppHistoryBackfillStatus.PENDING,
      WhatsAppHistoryBackfillStatus.RUNNING,
    ];
    if (!activelyRunning.includes(number.historyBackfillStatus)) {
      return this.getStatus(organizationId, numberId);
    }
    await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: { historyBackfillCancelRequested: true },
    });
    return this.getStatus(organizationId, numberId);
  }

  // ---------- Worker entry point ----------

  async runBackfill(job: HistorySyncJobData): Promise<void> {
    const number = await this.prisma.whatsAppNumber.findUnique({ where: { id: job.numberId } });
    if (!number) {
      this.logger.warn(`history-sync: number ${job.numberId} vanished before worker picked up`);
      return;
    }
    if (number.provider !== WhatsAppProvider.UNOFFICIAL) {
      this.logger.warn(`history-sync: ${number.id} is not UNOFFICIAL; skipping`);
      await this.markTerminal(number.id, WhatsAppHistoryBackfillStatus.FAILED, 'not an UNOFFICIAL number');
      return;
    }
    if (number.historyBackfillStatus === WhatsAppHistoryBackfillStatus.COMPLETE) {
      this.logger.log(`history-sync: ${number.id} already COMPLETE; no-op`);
      return;
    }
    if (!this.config.get('UNOFFICIAL_HISTORY_SYNC_ENABLED', { infer: true })) {
      this.logger.log(`history-sync: disabled by env; marking ${number.id} FAILED`);
      await this.markTerminal(number.id, WhatsAppHistoryBackfillStatus.FAILED, 'history sync disabled');
      return;
    }

    const gatewayUrl = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    if (!gatewayUrl) {
      this.logger.log(`history-sync: stub mode (no UNOFFICIAL_GATEWAY_URL); ${number.id} -> COMPLETE(0)`);
      await this.prisma.whatsAppNumber.update({
        where: { id: number.id },
        data: {
          historyBackfillStatus: WhatsAppHistoryBackfillStatus.COMPLETE,
          historyBackfillChatsTotal: 0,
          historyBackfillChatsDone: 0,
          historyBackfillMessagesImported: 0,
          historyBackfillStartedAt: new Date(),
          historyBackfillCompletedAt: new Date(),
          historyBackfillError: null,
        },
      });
      this.emitProgress(number.organizationId, number.id, 0, 0, 0, 'COMPLETE');
      return;
    }

    // Transition PENDING -> RUNNING and reset counters.
    const started = await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: {
        historyBackfillStatus: WhatsAppHistoryBackfillStatus.RUNNING,
        historyBackfillStartedAt: new Date(),
        historyBackfillCompletedAt: null,
        historyBackfillChatsTotal: null,
        historyBackfillChatsDone: 0,
        historyBackfillMessagesImported: 0,
        historyBackfillError: null,
        historyBackfillCancelRequested: false,
      },
    });
    this.realtime.emitWhatsAppNumberUpdated(started.organizationId, {
      numberId: started.id,
      historyBackfillStatus: 'RUNNING',
    });

    const historyLimit = Math.min(
      this.config.get('BAILEYS_HISTORY_PAGE_SIZE', { infer: true }),
      HistorySyncService.HISTORY_MAX_PER_CHAT,
    );
    const insertBatch = this.config.get('HISTORY_INSERT_BATCH_SIZE', { infer: true });
    const rps = this.config.get('HISTORY_RPS', { infer: true });
    const chatIntervalMs = Math.max(1, Math.round(1000 / rps));

    let chatsTotal = 0;
    let chatsDone = 0;
    let messagesImported = 0;
    let offset = 0;

    try {
      // Drain OpenWA's offset-paged chat list. The endpoint returns a bare array and caps at 1000
      // per page; empty page = we've walked the whole account.
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const page = await this.fetchChatsPage(
          gatewayUrl,
          number.phoneNumberId,
          number.accessToken,
          offset,
          HistorySyncService.CHATS_PAGE_SIZE,
        );
        if (page.length === 0) break;

        const filtered = page.filter((c) => !this.isGroupOrBroadcast(c));
        chatsTotal += filtered.length;

        // Publish chatsTotal as it grows so the FE progress bar gets an updating denominator.
        await this.prisma.whatsAppNumber.update({
          where: { id: number.id },
          data: { historyBackfillChatsTotal: chatsTotal },
        });

        for (const chat of filtered) {
          // Cancellation check between chats.
          const row = await this.prisma.whatsAppNumber.findUnique({
            where: { id: number.id },
            select: { historyBackfillCancelRequested: true },
          });
          if (row?.historyBackfillCancelRequested) {
            this.logger.log(`history-sync: ${number.id} cancel requested; stopping at chat ${chat.id}`);
            await this.finishWith(
              number,
              WhatsAppHistoryBackfillStatus.CANCELLED,
              chatsTotal,
              chatsDone,
              messagesImported,
              null,
            );
            return;
          }

          const chatStart = Date.now();
          try {
            const inserted = await this.processChat(
              gatewayUrl,
              number,
              chat,
              historyLimit,
              insertBatch,
            );
            messagesImported += inserted;
            chatsDone += 1;
          } catch (err) {
            if (this.isNonFatalChatError(err)) {
              this.logger.warn(
                `history-sync: ${number.id} chat ${chat.id} skipped: ${(err as Error).message}`,
              );
              chatsDone += 1;
            } else {
              throw err;
            }
          }

          await this.prisma.whatsAppNumber.update({
            where: { id: number.id },
            data: {
              historyBackfillChatsDone: chatsDone,
              historyBackfillMessagesImported: messagesImported,
            },
          });
          this.emitProgress(
            number.organizationId,
            number.id,
            chatsDone,
            chatsTotal,
            messagesImported,
            'RUNNING',
          );

          const elapsed = Date.now() - chatStart;
          if (elapsed < chatIntervalMs) {
            await sleep(chatIntervalMs - elapsed);
          }
        }

        // A short page means we're done; a full page means there may be more.
        if (page.length < HistorySyncService.CHATS_PAGE_SIZE) break;
        offset += HistorySyncService.CHATS_PAGE_SIZE;
      }

      await this.finishWith(
        number,
        WhatsAppHistoryBackfillStatus.COMPLETE,
        chatsTotal,
        chatsDone,
        messagesImported,
        null,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`history-sync: ${number.id} FAILED: ${message}`);
      await this.finishWith(
        number,
        WhatsAppHistoryBackfillStatus.FAILED,
        chatsTotal,
        chatsDone,
        messagesImported,
        message.slice(0, 500),
      );
    }
  }

  // ---------- Internal ----------

  private async processChat(
    gatewayUrl: string,
    number: WhatsAppNumber,
    chat: GatewayChat,
    historyLimit: number,
    insertBatch: number,
  ): Promise<number> {
    const messages = await this.fetchChatHistory(
      gatewayUrl,
      number.phoneNumberId,
      number.accessToken,
      chat.id,
      historyLimit,
    );

    const waId = normalizeWaId(chat.id);
    if (!waId) {
      throw new SkipChatError(`unresolvable JID ${chat.id}`);
    }

    const historical: HistoricalMessageInput[] = messages
      .map((m) => this.mapHistoricalMessage(m))
      .filter((m): m is HistoricalMessageInput => m !== null);

    // Prefer a saved WhatsApp name on the chat; fall back to phone digits so the row is never nameless.
    const profileName = chat.name && chat.name.trim().length > 0 ? chat.name : chat.phone ?? null;

    const { inserted } = await this.conversations.importHistoricalMessages({
      organizationId: number.organizationId,
      whatsappNumberId: number.id,
      waId,
      profileName,
      messages: historical,
      batchSize: insertBatch,
    });
    return inserted;
  }

  private mapHistoricalMessage(m: GatewayHistoryMessage): HistoricalMessageInput | null {
    if (!m.id) return null;
    const type = mapType(m.type ?? 'text');
    const direction = m.fromMe ? MessageDirection.OUTBOUND : MessageDirection.INBOUND;
    // OpenWA's ChatHistoryMessageDto timestamps are UNIX SECONDS.
    const ts = typeof m.timestamp === 'number' ? m.timestamp : 0;
    const millis = ts > 1e12 ? ts : ts * 1000; // tolerant: already-ms or seconds
    const timestamp = new Date(millis);
    const text = m.body && m.body.length > 0 ? m.body : null;

    return {
      waMessageId: m.id,
      direction,
      type,
      text,
      mediaUrl: null, // media out-of-scope day one (Chapter 9 req 6)
      timestamp,
      metadata: m as unknown as Prisma.InputJsonValue,
    };
  }

  private isGroupOrBroadcast(c: GatewayChat): boolean {
    if (c.isGroup === true) return true;
    if (c.kind && c.kind !== 'individual') return true;
    const id = c.id ?? '';
    return (
      id.endsWith('@g.us') ||
      id.includes('@broadcast') ||
      id.endsWith('@newsletter') ||
      id === 'status@broadcast'
    );
  }

  /**
   * Fetch one page of the account's chats. OpenWA returns a bare `ChatSummary[]` for
   *   GET /sessions/:sessionId/chats?limit=N&offset=N
   * (See openwa/src/modules/session/session.controller.ts :: getChats.)
   */
  private async fetchChatsPage(
    base: string,
    sessionId: string,
    apiKey: string,
    offset: number,
    limit: number,
  ): Promise<GatewayChat[]> {
    const url = new URL(`${base}/sessions/${encodeURIComponent(sessionId)}/chats`);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    const res = await this.gatewayFetch(url.toString(), apiKey);
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) {
      throw new Error(`Expected ChatSummary[] from chats endpoint, got ${typeof body}`);
    }
    return body as GatewayChat[];
  }

  /**
   * Fetch one chat's recent history. OpenWA returns a bare `ChatHistoryMessageDto[]` for
   *   GET /sessions/:sessionId/messages/:chatId/history?limit=N&deep=true
   * There is NO cursor paging on this route; `deep=true` raises the per-call ceiling to 2000.
   * (See openwa/src/modules/message/message.controller.ts :: getChatHistory.)
   */
  private async fetchChatHistory(
    base: string,
    sessionId: string,
    apiKey: string,
    chatId: string,
    limit: number,
  ): Promise<GatewayHistoryMessage[]> {
    const url = new URL(
      `${base}/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chatId)}/history`,
    );
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('deep', 'true');
    const res = await this.gatewayFetch(url.toString(), apiKey);
    if (res.status === 404) throw new SkipChatError('chat not found on gateway');
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) {
      throw new Error(`Expected ChatHistoryMessageDto[] from history endpoint, got ${typeof body}`);
    }
    return body as GatewayHistoryMessage[];
  }

  private async gatewayFetch(url: string, apiKey: string): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'X-API-Key': apiKey },
        signal: AbortSignal.timeout(600_000),
      });
    } catch (err) {
      throw new ServiceUnavailableException(`Gateway unreachable: ${(err as Error).message}`);
    }
    if (res.status === 429) {
      throw new RateLimitedError('gateway rate-limited');
    }
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => '');
      throw new Error(`Gateway ${res.status}: ${text.slice(0, 200)}`);
    }
    return res;
  }

  private isNonFatalChatError(err: unknown): boolean {
    return err instanceof SkipChatError || err instanceof RateLimitedError;
  }

  private async markTerminal(
    numberId: string,
    status: WhatsAppHistoryBackfillStatus,
    error: string | null,
  ): Promise<void> {
    await this.prisma.whatsAppNumber.update({
      where: { id: numberId },
      data: {
        historyBackfillStatus: status,
        historyBackfillCompletedAt: new Date(),
        historyBackfillError: error ?? null,
      },
    });
  }

  private async finishWith(
    number: WhatsAppNumber,
    status: WhatsAppHistoryBackfillStatus,
    chatsTotal: number,
    chatsDone: number,
    messagesImported: number,
    error: string | null,
  ): Promise<void> {
    await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: {
        historyBackfillStatus: status,
        historyBackfillCompletedAt: new Date(),
        historyBackfillChatsTotal: chatsTotal,
        historyBackfillChatsDone: chatsDone,
        historyBackfillMessagesImported: messagesImported,
        historyBackfillError: error,
        historyBackfillCancelRequested: false,
      },
    });
    this.realtime.emitWhatsAppNumberUpdated(number.organizationId, {
      numberId: number.id,
      historyBackfillStatus: status,
    });
    this.emitProgress(
      number.organizationId,
      number.id,
      chatsDone,
      chatsTotal,
      messagesImported,
      status === WhatsAppHistoryBackfillStatus.COMPLETE
        ? 'COMPLETE'
        : status === WhatsAppHistoryBackfillStatus.CANCELLED
          ? 'CANCELLED'
          : 'FAILED',
      error,
    );
  }

  private emitProgress(
    organizationId: string,
    numberId: string,
    chatsDone: number,
    chatsTotal: number | null,
    messagesImported: number,
    status: 'RUNNING' | 'COMPLETE' | 'FAILED' | 'CANCELLED',
    error: string | null = null,
  ): void {
    this.realtime.emitHistoryProgress(organizationId, {
      numberId,
      chatsDone,
      chatsTotal,
      messagesImported,
      status,
      error,
    });
  }

  private async loadOrThrow(organizationId: string, numberId: string): Promise<WhatsAppNumber> {
    const number = await this.prisma.whatsAppNumber.findUnique({ where: { id: numberId } });
    if (!number || number.organizationId !== organizationId) {
      throw new NotFoundException('WhatsApp number not found');
    }
    return number;
  }
}

class SkipChatError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'SkipChatError';
  }
}

class RateLimitedError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'RateLimitedError';
  }
}

function normalizeWaId(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  return jid.split('@')[0]?.replace(/\D/g, '') || undefined;
}

function mapType(t: string): MessageType {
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
