import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import { MetaCloudProvider } from './providers/meta-cloud.provider';
import { ThreeSixtyDialogProvider } from './providers/threesixty-dialog.provider';
import { UnofficialProvider } from './providers/unofficial.provider';
import type { IWhatsAppProvider } from './providers/whatsapp-provider.interface';
import type { SendTextRequest, SendTextResponse } from './whatsapp.types';

/**
 * Public WhatsApp facade. Routes each send to the provider recorded on the
 * number (Meta, 360dialog, or the unofficial gateway) and owns webhook signature verification.
 */
@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly providers: Record<SendTextRequest['provider'], IWhatsAppProvider>;
  private readonly appSecret: string;
  /** HMAC secrets accepted for unofficial-gateway webhooks (>1 only during a rotation window). */
  private readonly gatewayWebhookSecrets: string[];

  constructor(
    config: ConfigService<Env, true>,
    meta: MetaCloudProvider,
    threeSixty: ThreeSixtyDialogProvider,
    unofficial: UnofficialProvider,
  ) {
    this.providers = { META: meta, THREESIXTYDIALOG: threeSixty, UNOFFICIAL: unofficial };
    this.appSecret = config.get('META_APP_SECRET', { infer: true });
    this.gatewayWebhookSecrets = config
      .get('UNOFFICIAL_GATEWAY_WEBHOOK_SECRET', { infer: true })
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!this.appSecret) {
      this.logger.warn('META_APP_SECRET not set — Meta sends stubbed, webhook signatures skipped');
    }
  }

  sendText(req: SendTextRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendText(req);
  }

  /**
   * Verify the webhook payload's authenticity.
   * - Unofficial gateway: when `gatewaySignatureHeader` is present the request claims to come from
   *   our OpenWA gateway and MUST carry a valid HMAC-SHA256 (over the raw body) under a configured
   *   gateway secret. Unlike the 360dialog fallback this is authenticated, never accept-all.
   * - Meta: HMAC-SHA256 against META_APP_SECRET and the raw body.
   * - 360dialog / stub: no Meta HMAC is present, so accept. Secure these by using an unguessable
   *   webhook URL (and optionally IP allowlisting).
   *   TODO: add a shared-secret token check for 360dialog webhooks.
   */
  verifyWebhookSignature(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    gatewaySignatureHeader?: string | undefined,
  ): boolean {
    // A request presenting the gateway header is held to the gateway contract exclusively.
    if (gatewaySignatureHeader !== undefined) {
      if (this.gatewayWebhookSecrets.length === 0) {
        this.logger.warn('Gateway webhook received but UNOFFICIAL_GATEWAY_WEBHOOK_SECRET is unset — rejecting');
        return false;
      }
      return this.gatewayWebhookSecrets.some((secret) => {
        const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
        return this.safeEqual(expected, gatewaySignatureHeader);
      });
    }

    if (!this.appSecret) return true; // stub / 360dialog
    if (!signatureHeader) return true; // non-Meta source (e.g. 360dialog forward)

    const expected = `sha256=${createHmac('sha256', this.appSecret).update(rawBody).digest('hex')}`;
    return this.safeEqual(expected, signatureHeader);
  }

  /** Length-checked, timing-safe string comparison (timingSafeEqual throws on unequal lengths). */
  private safeEqual(expected: string, actual: string): boolean {
    const a = Buffer.from(expected);
    const b = Buffer.from(actual);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
}
