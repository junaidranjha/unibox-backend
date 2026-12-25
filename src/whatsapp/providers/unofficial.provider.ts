import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type { SendTextRequest, SendTextResponse } from '../whatsapp.types';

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

/**
 * Self-hosted OpenWA gateway client (Baileys / whatsapp-web.js engine).
 *
 * The gateway is deployed as a separate tier and called over HTTP exactly as 360dialog is. Routing:
 *   POST {UNOFFICIAL_GATEWAY_URL}/sessions/{sessionId}/messages/send-text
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

  constructor(config: ConfigService<Env, true>) {
    this.gatewayUrl = config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }).replace(/\/+$/, '');
    this.enabled = config.get('UNOFFICIAL_ENABLED', { infer: true });
    this.stubMode =
      !this.gatewayUrl && config.get('NODE_ENV', { infer: true }) !== 'production';
  }

  async sendText(req: SendTextRequest): Promise<SendTextResponse> {
    if (!this.enabled) {
      throw new Error('Unofficial send failed: QR-linked numbers are turned off on this server');
    }

    if (this.stubMode) {
      this.logger.debug(`[STUB] send text to ${req.to} via session ${req.phoneNumberId}`);
      return { waMessageId: `wamid.unofficial.stub.${randomUUID()}` };
    }

    if (!this.gatewayUrl) {
      throw new Error('Unofficial send failed: UNOFFICIAL_GATEWAY_URL is not configured');
    }

    if (!req.phoneNumberId) {
      // An UNOFFICIAL number with no linked gateway session: fail fast rather than leak a 404.
      throw new Error('Unofficial send failed: number has no connected gateway session');
    }

    const url = `${this.gatewayUrl}/sessions/${encodeURIComponent(req.phoneNumberId)}/messages/send-text`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'X-API-Key': req.accessToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatId: `${req.to.replace(/^\+/, '')}@c.us`,
          text: req.body,
        }),
        signal: AbortSignal.timeout(UnofficialProvider.SEND_TIMEOUT_MS),
      });
    } catch (err) {
      // Network error / timeout — surface as a retriable failure, do not mark the row terminally failed.
      throw new Error(`Unofficial send failed (gateway unreachable): ${(err as Error).message}`);
    }

    if (!res.ok) {
      throw new Error(`Unofficial send failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { messageId?: string };
    if (!data.messageId) {
      // A 2xx with no id must not mark a message SENT without a provider id.
      throw new Error('Unofficial send failed: gateway returned no messageId');
    }
    return { waMessageId: data.messageId };
  }

  /**
   * The current contract is text-only, so there is no template send path yet. This exists so a
   * future template-capable call site fails with a typed error rather than silently degrading.
   */
  sendTemplate(): never {
    throw new TemplateUnsupportedError();
  }
}
