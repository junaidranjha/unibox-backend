import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type {
  AddressNow,
  DownloadedMedia,
  DownloadMediaRequest,
  SendMediaRequest,
  SendTextRequest,
  SendTextResponse,
  WhatsAppRoute,
} from '../whatsapp.types';
import { failedRequest, refusedSend, WhatsAppSendError } from '../send-error';
import { fetchFile } from './cloud-api';

/**
 * Thrown when a template / HSM send is attempted through the unofficial provider. Unofficial
 * engines (Baileys / whatsapp-web.js) have no official template system, so such a send is rejected
 * rather than silently downgraded to a plain text send.
 * See docs/providers/unofficial-wa-provider.spec.md, Chapter 5.
 */
export class TemplateUnsupportedError extends Error {
  constructor() {
    super('Template/HSM sends are not supported by the unofficial provider');
    this.name = 'TemplateUnsupportedError';
  }
}

const notSent = (detail: string): WhatsAppSendError =>
  new WhatsAppSendError(
    `Unofficial send failed: ${detail}`,
    'This number cannot send right now. Ask an admin to check its connection.',
    true,
  );

/**
 * Self-hosted OpenWA gateway client (Baileys / whatsapp-web.js engine).
 *
 * The gateway is deployed as a separate tier and called over HTTP exactly as 360dialog is. Routing:
 *   POST {UNOFFICIAL_GATEWAY_URL}/sessions/{sessionId}/messages/send-{text,image,video,audio,document}
 * where `sessionId` is the OpenWA session id — equal to the number's synthesized `phoneNumberId`
 * (one key for both send routing and inbound webhook lookup) — and the per-session API key travels
 * in `X-API-Key` (carried in req.accessToken, as the D360-API-KEY is for 360dialog).
 *
 * Every send fails while UNOFFICIAL_ENABLED is false (the default).
 *
 * Stub mode: outside production, when UNOFFICIAL_GATEWAY_URL is unset the provider returns a fake id
 * so local dev works offline. In production the same send fails, so the message is marked FAILED.
 *
 * See docs/providers/unofficial-wa-provider.spec.md, Chapter 1.
 */
@Injectable()
export class UnofficialProvider implements IWhatsAppProvider {
  readonly name = 'UNOFFICIAL' as const;
  private readonly logger = new Logger(UnofficialProvider.name);
  private readonly enabled: boolean;
  private readonly gatewayUrl: string;
  private readonly stubMode: boolean;
  private static readonly SEND_TIMEOUT_MS = 15_000;
  private static readonly FILE_TIMEOUT_MS = 60_000;

  constructor(config: ConfigService<Env, true>) {
    this.gatewayUrl = config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    this.enabled = config.get('UNOFFICIAL_ENABLED', { infer: true });
    this.stubMode =
      !this.gatewayUrl && config.get('NODE_ENV', { infer: true }) !== 'production';
  }

  sendText(req: SendTextRequest): Promise<SendTextResponse> {
    return this.send(req, 'send-text', { text: req.body }, UnofficialProvider.SEND_TIMEOUT_MS);
  }

  sendNumberRequest(): Promise<SendTextResponse> {
    return Promise.reject(new WhatsAppSendError('not supported by the gateway', 'This number cannot ask for a phone number.', false));
  }

  /** The gateway has its own call for this, which we do not use yet. The app does not offer it. */
  sendReaction(): Promise<SendTextResponse> {
    return Promise.reject(new WhatsAppSendError('reactions not supported by the gateway', 'Reactions do not work on this number yet.', false));
  }

  sendMedia(req: SendMediaRequest): Promise<SendTextResponse> {
    return this.send(
      req,
      `send-${req.kind}`,
      {
        base64: req.data.toString('base64'),
        mimetype: req.mimeType,
        ...(req.fileName ? { filename: req.fileName } : {}),
        ...(req.caption && req.kind !== 'audio' ? { caption: req.caption } : {}),
      },
      UnofficialProvider.FILE_TIMEOUT_MS,
    );
  }

  async downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia> {
    if (!this.enabled || !this.gatewayUrl) throw new Error('Media download failed: gateway is off');
    if (!req.chatId) throw new Error('Media download failed: chat is unknown');
    const path = [req.phoneNumberId, 'messages', req.chatId, req.mediaId, 'media'];
    return fetchFile(`${this.gatewayUrl}/sessions/${path.map(encodeURIComponent).join('/')}`, {
      'X-API-Key': req.accessToken,
    });
  }

  private async send(
    req: WhatsAppRoute & { to: AddressNow },
    action: string,
    content: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<SendTextResponse> {
    if (!this.enabled) throw notSent('QR-linked numbers are turned off on this server');

    if (this.stubMode) {
      this.logger.debug(`[STUB] ${action} via session ${req.phoneNumberId}`);
      return { waMessageId: `wamid.unofficial.stub.${randomUUID()}` };
    }
    if (!this.gatewayUrl) throw notSent('UNOFFICIAL_GATEWAY_URL is not configured');
    // An UNOFFICIAL number with no linked gateway session: fail fast rather than leak a 404.
    if (!req.phoneNumberId) throw notSent('number has no connected gateway session');
    const to = typeof req.to === 'function' ? await req.to() : req.to;
    if (typeof to !== 'string') throw notSent('the gateway needs a phone number');

    const url = `${this.gatewayUrl}/sessions/${encodeURIComponent(req.phoneNumberId)}/messages/${action}`;
    let res: Response;
    let body: string;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'X-API-Key': req.accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: `${to.replace(/^\+/, '')}@c.us`, ...content }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await res.text();
    } catch (err) {
      throw failedRequest('Unofficial', err);
    }
    if (!res.ok) throw refusedSend('Unofficial', res.status, body);
    let messageId: string | undefined;
    try {
      messageId = (JSON.parse(body) as { messageId?: string }).messageId;
    } catch {
      /* handled below */
    }
    // A 2xx with no id must not mark a message SENT without a provider id.
    if (!messageId) throw failedRequest('Unofficial', new Error('gateway returned no messageId'));
    return { waMessageId: messageId };
  }

  /**
   * Meta's approved messages do not exist for these numbers, and the app does not offer them.
   */
  sendTemplate(): never {
    throw new TemplateUnsupportedError();
  }
}
