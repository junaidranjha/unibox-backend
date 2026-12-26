import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MessageDirection, MessageType, OutageResult, Prisma, WhatsAppProvider } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { Env } from 'src/config/env.schema';
import { ConversationsService, type GatewayMessage } from 'src/conversations/conversations.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { describeRefusal } from 'src/whatsapp/send-error';
import { missedMessages } from './number-outages';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

/** A chat as returned by GET /api/sessions/{sid}/chats (ChatSummaryDto). */
interface GatewayChat {
  id: string;
  name?: string | null;
  kind?: string; // individual | group | channel | status | broadcast | unknown
  isGroup?: boolean;
  timestamp?: number | null; // unix seconds of last activity
}

/** A message from GET /api/sessions/{sid}/messages/{chatId}/history (ChatHistoryMessageDto). */
interface GatewayHistoryMessage {
  id?: string;
  chatId?: string;
  from?: string;
  to?: string;
  body?: string | null;
  type?: string;
  timestamp?: number | null;
  fromMe?: boolean;
  isGroup?: boolean;
  author?: string | null;
  senderPhone?: string | null;
  isLidSender?: boolean;
  contact?: { pushName?: string | null; name?: string | null } | null;
  media?: { mimetype?: string; data?: string } | null;
}

/** Imported customer messages older than this do not count as waiting for a reply. */
const HISTORY_WAITING_MS = 7 * 24 * 60 * 60_000;
const CHAT_PAGE = 200;
const MAX_CHATS = 1000; // safety cap for one sync
const MEDIA_TYPES = new Set<MessageType>([
  MessageType.IMAGE,
  MessageType.VIDEO,
  MessageType.AUDIO,
  MessageType.DOCUMENT,
]);

/**
 * Backfills a connected unofficial number's previous chats into ingeniousTrio by actively fetching each
 * 1:1 chat's history from the gateway (works on the whatsapp-web.js engine). Idempotent: re-running
 * imports only messages not already stored (dedup on message id).
 */
@Injectable()
export class UnofficialHistorySyncService {
  private readonly logger = new Logger(UnofficialHistorySyncService.name);
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly numbers: WhatsAppNumbersService,
    private readonly conversations: ConversationsService,
    private readonly storage: MediaStorageService,
    private readonly credentials: CredentialsService,
  ) {}

  /** Import in the background. Throws when it cannot start; later errors are only logged. */
  async syncInBackground(organizationId: string, numberId: string): Promise<void> {
    if (!this.config.get('UNOFFICIAL_ENABLED', { infer: true })) {
      throw new ServiceUnavailableException('QR-linked numbers are turned off on this server');
    }
    // Connected also means that the linked phone is the right one. Never import another phone's chats.
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (number.provider !== WhatsAppProvider.UNOFFICIAL || !number.isConnected) {
      throw new BadRequestException('Connect this number first, then add its older chats.');
    }
    void this.sync(organizationId, numberId)
      .catch(async (err) => {
        this.logger.error(`History sync for ${numberId} failed: ${(err as Error).message}`);
        await this.numbers.recordFetched(organizationId, numberId, OutageResult.NOTHING);
      })
      .catch((err) => this.logger.error(`History sync for ${numberId}: ${(err as Error).message}`));
  }

  async sync(
    organizationId: string,
    numberId: string,
  ): Promise<{ imported: number; scanned: number; chats: number }> {
    if (this.inFlight.has(numberId)) {
      this.logger.warn(`History sync already running for ${numberId}; skipping`);
      return { imported: 0, scanned: 0, chats: 0 };
    }
    this.inFlight.add(numberId);
    try {
      return await this.run(organizationId, numberId);
    } finally {
      this.inFlight.delete(numberId);
    }
  }

  private async run(
    organizationId: string,
    numberId: string,
  ): Promise<{ imported: number; scanned: number; chats: number }> {
    const number = await this.numbers.getEntity(organizationId, numberId);
    if (
      number.provider !== WhatsAppProvider.UNOFFICIAL ||
      !number.externalId ||
      !number.isConnected
    ) {
      throw new Error('Number is not a connected unofficial session');
    }
    const sessionId = number.externalId;
    const apiKey = this.credentials.decrypt(number.accessToken);
    const lidCache = new Map<string, string | undefined>();
    const missed = await missedMessages(this.prisma, numberId, new Date(Date.now() - HISTORY_WAITING_MS));

    let imported = 0;
    let scanned = 0;
    let chatsDone = 0;

    const chats = await this.listIndividualChats(sessionId, apiKey);
    this.logger.log(`History sync ${numberId}: ${chats.length} individual chats to scan`);

    for (const chat of chats) {
      if (chatsDone >= MAX_CHATS) break;
      chatsDone++;

      const contactWaId = await this.resolveChatContact(sessionId, apiKey, chat, lidCache);
      if (!contactWaId) continue;

      const perChat = this.config.get('UNOFFICIAL_HISTORY_MESSAGES_PER_CHAT', { infer: true });
      let history: GatewayHistoryMessage[];
      try {
        history = await this.gatewayGet<GatewayHistoryMessage[]>(
          `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chat.id)}/history?limit=${perChat}&deep=true`,
          apiKey,
        );
      } catch (err) {
        this.logger.warn(`History fetch for a chat of ${numberId} failed: ${(err as Error).message}`);
        continue;
      }

      // upsert the conversation once per chat (uses the best display name we have)
      const profileName = chat.name ?? undefined;
      const { conversation } = await this.conversations.upsertFromInbound({
        organizationId: number.organizationId,
        whatsappNumberId: number.id,
        waId: contactWaId,
        profileName,
      });

      // Second pass: pull inline media (base64) for the recent window — but only when the chat
      // actually has media messages, so text-only chats skip this heavy fetch entirely.
      const hasMedia = history.some((m) => MEDIA_TYPES.has(mapType(m.type ?? 'text')));
      const mediaMap = hasMedia
        ? await this.fetchMediaMap(sessionId, apiKey, chat.id)
        : new Map<string, { mimetype?: string; data?: string }>();

      await this.conversations.settle([conversation.id], missed.settledAt);
      const messages: GatewayMessage[] = [];
      for (const msg of history) {
        scanned++;
        const waMessageId = msg.id;
        if (!waMessageId || msg.type === 'reaction') continue;
        const type = mapType(msg.type ?? 'text');
        let mediaUrl: string | undefined;
        if (MEDIA_TYPES.has(type)) {
          const inline = mediaMap.get(waMessageId);
          if (inline) mediaUrl = await this.saveBase64Media(conversation.id, waMessageId, inline);
        }
        messages.push({
          organizationId: number.organizationId,
          waMessageId,
          direction: msg.fromMe ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
          type,
          text: msg.body ?? undefined,
          mediaUrl,
          timestamp: msg.timestamp ? new Date(msg.timestamp * 1000) : new Date(),
          metadata: msg as unknown as Prisma.InputJsonValue,
        });
      }
      const added = await this.conversations.recordHistory(conversation.id, messages, missed);
      imported += added.length;
      // Also when nothing is new: an earlier try may have stopped right after storing the messages.
      await this.conversations.settleHistory(conversation.id, missed);
    }
    // Never "all": a chat can fail, and of each only the newest messages are read.
    await this.numbers.recordFetched(organizationId, numberId, OutageResult.PART);

    this.logger.log(
      `History sync ${numberId}: imported ${imported} of ${scanned} across ${chatsDone} chats`,
    );
    return { imported, scanned, chats: chatsDone };
  }

  private async listIndividualChats(sessionId: string, apiKey: string): Promise<GatewayChat[]> {
    const out: GatewayChat[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.gatewayGet<GatewayChat[]>(
        `/sessions/${encodeURIComponent(sessionId)}/chats?limit=${CHAT_PAGE}&offset=${offset}`,
        apiKey,
      );
      if (!page.length) break;
      for (const c of page) {
        const id = c.id ?? '';
        const isGroupish =
          c.isGroup === true ||
          c.kind === 'group' ||
          c.kind === 'channel' ||
          c.kind === 'status' ||
          c.kind === 'broadcast' ||
          id.endsWith('@g.us') ||
          id.endsWith('@newsletter') ||
          id.includes('@broadcast');
        if (id && !isGroupish) out.push(c);
      }
      offset += page.length;
      if (page.length < CHAT_PAGE || offset >= MAX_CHATS) break;
    }
    // Most recently active chats first, so the inbox fills with relevant conversations immediately.
    out.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
    return out;
  }

  /** Determine the 1:1 contact's phone (waId) for a chat, resolving @lid ids to a real number. */
  private async resolveChatContact(
    sessionId: string,
    apiKey: string,
    chat: GatewayChat,
    lidCache: Map<string, string | undefined>,
  ): Promise<string | undefined> {
    const id = chat.id;
    if (id.endsWith('@lid')) {
      if (!lidCache.has(id)) {
        lidCache.set(id, await this.resolveLidToPhone(sessionId, id, apiKey));
      }
      return lidCache.get(id) ?? digits(id);
    }
    return digits(id);
  }

  private async resolveLidToPhone(
    sessionId: string,
    lid: string,
    apiKey: string,
  ): Promise<string | undefined> {
    try {
      const data = await this.gatewayGet<{ phone?: string | null }>(
        `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(lid)}/phone`,
        apiKey,
      );
      const phone = data.phone ? data.phone.replace(/\D/g, '') : '';
      return phone || undefined;
    } catch (err) {
      this.logger.warn(`A hidden phone number was not found: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Pull inline base64 media for a chat's recent messages (includeMedia=true; no deep, so capped at
   * the most recent 100). Returns messageId -> {mimetype, data}. Never throws.
   */
  private async fetchMediaMap(
    sessionId: string,
    apiKey: string,
    chatId: string,
  ): Promise<Map<string, { mimetype?: string; data?: string }>> {
    const map = new Map<string, { mimetype?: string; data?: string }>();
    try {
      const rows = await this.gatewayGet<GatewayHistoryMessage[]>(
        `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chatId)}/history?limit=100&includeMedia=true`,
        apiKey,
        45_000,
      );
      for (const r of rows) {
        if (r.id && r.media?.data) map.set(r.id, r.media);
      }
    } catch (err) {
      this.logger.debug(`Files of a chat not fetched: ${(err as Error).message}`);
    }
    return map;
  }

  /** Store inline base64 media; return its /media/... value, or undefined when that fails. */
  private async saveBase64Media(
    conversationId: string,
    messageId: string,
    media: { mimetype?: string; data?: string },
  ): Promise<string | undefined> {
    if (!media.data) return undefined;
    try {
      const data = Buffer.from(media.data, 'base64');
      return await this.storage.save(conversationId, data, media.mimetype ?? '', messageId);
    } catch (err) {
      this.logger.debug(`Media save failed for ${messageId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** Its errors are logged, so they never hold the path or the answer: both can hold a phone number. */
  private async gatewayGet<T>(path: string, apiKey: string, timeoutMs = 120_000): Promise<T> {
    const base = this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    const url = `${base}${path}`;
    // Retry on 429 (rate limit) with exponential backoff.
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        headers: { 'X-API-Key': apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        // The parser's own message quotes the answer.
        return (await res.json().catch(() => Promise.reject(new Error('Gateway answer could not be read')))) as T;
      }
      if (res.status === 429 && attempt < 5) {
        await sleep(Math.min(1000 * 2 ** attempt, 15_000));
        continue;
      }
      throw new Error(`Gateway refused: ${describeRefusal(res.status, await res.text()).log}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function digits(jid: string | undefined): string | undefined {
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
