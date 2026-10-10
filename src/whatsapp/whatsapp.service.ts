import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import { MetaCloudProvider } from './providers/meta-cloud.provider';
import { ThreeSixtyDialogProvider } from './providers/threesixty-dialog.provider';
import type { IWhatsAppProvider } from './providers/whatsapp-provider.interface';
import type { SendTextRequest, SendTextResponse } from './whatsapp.types';

/**
 * Public WhatsApp facade. Routes each send to the provider recorded on the
 * number (Meta or 360dialog) and owns webhook signature verification.
 */
@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly providers: Record<SendTextRequest['provider'], IWhatsAppProvider>;
  private readonly appSecret: string;

  constructor(
    config: ConfigService<Env, true>,
    meta: MetaCloudProvider,
    threeSixty: ThreeSixtyDialogProvider,
  ) {
    this.providers = { META: meta, THREESIXTYDIALOG: threeSixty };
    this.appSecret = config.get('META_APP_SECRET', { infer: true });
    if (!this.appSecret) {
      this.logger.warn('META_APP_SECRET not set — Meta sends stubbed, webhook signatures skipped');
    }
  }

  sendText(req: SendTextRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendText(req);
  }

  /**
   * Verify the webhook payload's authenticity.
   * - Meta: HMAC-SHA256 against META_APP_SECRET and the raw body.
   * - 360dialog / stub: no Meta HMAC is present, so accept. Secure these by
   *   using an unguessable webhook URL (and optionally IP allowlisting).
   *   TODO: add a shared-secret token check for 360dialog webhooks.
   */
  verifyWebhookSignature(rawBody: Buffer | string, signatureHeader: string | undefined): boolean {
    if (!this.appSecret) return true; // stub / 360dialog
    if (!signatureHeader) return true; // non-Meta source (e.g. 360dialog forward)

    const expected = `sha256=${createHmac('sha256', this.appSecret).update(rawBody).digest('hex')}`;
    const a = Buffer.from(expected);
    const b = Buffer.from(signatureHeader);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
}
