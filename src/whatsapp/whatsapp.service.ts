import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { parseSecretList, type Env } from 'src/config/env.schema';
import type { WebhookSource } from 'src/queues/queue.constants';
import { MetaCloudProvider } from './providers/meta-cloud.provider';
import { ThreeSixtyDialogProvider } from './providers/threesixty-dialog.provider';
import { UnofficialProvider } from './providers/unofficial.provider';
import type { IWhatsAppProvider } from './providers/whatsapp-provider.interface';
import type {
  DownloadedMedia,
  DownloadMediaRequest,
  MetaLimit,
  MetaPhone,
  MetaTemplate,
  NewMetaTemplate,
  PhoneAppSync,
  SendingHealth,
  SendMediaRequest,
  SendReactionRequest,
  SendTemplateRequest,
  SendTextRequest,
  SendTextResponse,
} from './whatsapp.types';

/** Header our 360dialog webhook registration asks 360dialog to send with every event. */
export const THREESIXTY_WEBHOOK_SECRET_HEADER = 'X-Unibox-Webhook-Secret';

/**
 * Public WhatsApp facade. Routes each send to the provider recorded on the
 * number (Meta, 360dialog, or the unofficial gateway) and owns webhook authentication.
 */
@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly providers: Record<SendTextRequest['provider'], IWhatsAppProvider>;
  private readonly appSecret: string;
  // More than one entry only during a rotation window.
  private readonly threeSixtySecrets: string[];
  private readonly gatewaySecrets: string[];
  private readonly unofficialEnabled: boolean;
  private readonly isProduction: boolean;

  constructor(
    config: ConfigService<Env, true>,
    private readonly meta: MetaCloudProvider,
    threeSixty: ThreeSixtyDialogProvider,
    unofficial: UnofficialProvider,
  ) {
    this.providers = { META: meta, THREESIXTYDIALOG: threeSixty, UNOFFICIAL: unofficial };
    this.appSecret = config.get('META_APP_SECRET', { infer: true });
    this.threeSixtySecrets = parseSecretList(
      config.get('THREESIXTY_WEBHOOK_SECRET', { infer: true }),
    );
    this.gatewaySecrets = parseSecretList(
      config.get('UNOFFICIAL_GATEWAY_WEBHOOK_SECRET', { infer: true }),
    );
    this.unofficialEnabled = config.get('UNOFFICIAL_ENABLED', { infer: true });
    this.isProduction = config.get('NODE_ENV', { infer: true }) === 'production';
    if (!this.appSecret && !this.isProduction) {
      this.logger.warn('META_APP_SECRET not set — Meta sends are stubbed');
    }
  }

  sendText(req: SendTextRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendText(req);
  }

  sendMedia(req: SendMediaRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendMedia(req);
  }

  sendNumberRequest(req: SendTextRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendNumberRequest(req);
  }

  sendTemplate(req: SendTemplateRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendTemplate(req);
  }

  sendReaction(req: SendReactionRequest): Promise<SendTextResponse> {
    return this.providers[req.provider].sendReaction(req);
  }

  /** Fetch a file a customer sent. */
  downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia> {
    return this.providers[req.provider].downloadMedia(req);
  }

  /** Prove with an access token that its owner may use this Meta number. See MetaCloudProvider.findPhone. */
  findMetaPhone(wabaId: string, phoneNumberId: string, accessToken: string): Promise<MetaPhone | null> {
    return this.meta.findPhone(wabaId, phoneNumberId, accessToken);
  }

  // Meta's account calls. See MetaCloudProvider for what each one does.

  exchangeMetaCode(code: string): Promise<string> {
    return this.meta.exchangeCode(code);
  }

  metaPhonesOf(wabaId: string, accessToken: string): Promise<MetaPhone[]> {
    return this.meta.phonesOf(wabaId, accessToken);
  }

  subscribeToMeta(wabaId: string, accessToken: string): Promise<void> {
    return this.meta.subscribe(wabaId, accessToken);
  }

  isSubscribedAtMeta(wabaId: string, accessToken: string): Promise<boolean | null> {
    return this.meta.isSubscribed(wabaId, accessToken);
  }

  isOwnMetaToken(accessToken: string): Promise<boolean> {
    return this.meta.isOwnToken(accessToken);
  }

  unsubscribeFromMeta(wabaId: string, accessToken: string): Promise<void> {
    return this.meta.unsubscribe(wabaId, accessToken);
  }

  worksNextToPhoneApp(phoneNumberId: string, accessToken: string): Promise<boolean> {
    return this.meta.worksNextToPhoneApp(phoneNumberId, accessToken);
  }

  sendingHealthAtMeta(phoneNumberId: string, accessToken: string): Promise<SendingHealth | null> {
    return this.meta.sendingHealth(phoneNumberId, accessToken);
  }

  timeZoneAtMeta(wabaId: string, accessToken: string): Promise<number | null> {
    return this.meta.timeZoneOf(wabaId, accessToken);
  }

  requestPhoneAppSync(phoneNumberId: string, accessToken: string, what: PhoneAppSync): Promise<string | null> {
    return this.meta.requestPhoneAppSync(phoneNumberId, accessToken, what);
  }

  createMetaTemplate(
    wabaId: string,
    accessToken: string,
    template: NewMetaTemplate,
  ): Promise<{ id?: string; status?: string; category?: string }> {
    return this.meta.createTemplate(wabaId, accessToken, template);
  }

  metaTemplatesOf(wabaId: string, accessToken: string): Promise<{ templates: MetaTemplate[]; isComplete: boolean } | null> {
    return this.meta.templatesOf(wabaId, accessToken);
  }

  metaLimitOf(wabaId: string, phoneNumberId: string, accessToken: string): Promise<MetaLimit | null> {
    return this.meta.limitOf(wabaId, phoneNumberId, accessToken);
  }

  deleteMetaTemplate(wabaId: string, accessToken: string, id: string, name: string): Promise<void> {
    return this.meta.deleteTemplate(wabaId, accessToken, id, name);
  }

  /**
   * Authenticate a request to the shared Meta / 360dialog route and say who sent it.
   * - Meta signs the raw body with META_APP_SECRET (X-Hub-Signature-256).
   * - 360dialog does not sign, so it returns our shared secret in THREESIXTY_WEBHOOK_SECRET_HEADER.
   * Returns null when the request must be rejected.
   */
  authenticateCloudWebhook(
    rawBody: Buffer | string,
    headers: { metaSignature?: string; threeSixtySecret?: string },
  ): Exclude<WebhookSource, 'UNOFFICIAL'> | null {
    const { metaSignature, threeSixtySecret } = headers;
    if (threeSixtySecret && this.threeSixtySecrets.some((s) => this.safeEqual(s, threeSixtySecret))) {
      return 'THREESIXTYDIALOG';
    }
    if (this.appSecret && this.verifyHmac(rawBody, metaSignature, [this.appSecret])) return 'META';

    const anySecret = !!this.appSecret || this.threeSixtySecrets.length > 0;
    return this.allowUnsigned(anySecret, 'whatsapp') ? 'UNVERIFIED' : null;
  }

  /** Authenticate an OpenWA gateway event (X-OpenWA-Signature). Null means reject. */
  authenticateGatewayWebhook(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): Extract<WebhookSource, 'UNOFFICIAL' | 'UNVERIFIED'> | null {
    if (!this.unofficialEnabled) return null;
    if (this.verifyHmac(rawBody, signature, this.gatewaySecrets)) return 'UNOFFICIAL';
    return this.allowUnsigned(this.gatewaySecrets.length > 0, 'unofficial') ? 'UNVERIFIED' : null;
  }

  /** Unsigned webhooks are a local-dev convenience: never in production, never once a secret is set. */
  private allowUnsigned(secretConfigured: boolean, route: string): boolean {
    if (secretConfigured) return false;
    if (this.isProduction) {
      this.logger.error(`Rejected ${route} webhook: no webhook secret is configured for this route`);
      return false;
    }
    this.logger.warn(`Accepting unsigned ${route} webhook: no secret configured (non-production only)`);
    return true;
  }

  private verifyHmac(
    rawBody: Buffer | string,
    signature: string | undefined,
    secrets: string[],
  ): boolean {
    if (!signature) return false;
    return secrets.some((secret) => {
      const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
      return this.safeEqual(expected, signature);
    });
  }

  /** Timing-safe comparison. Hashing first gives equal lengths, which timingSafeEqual requires. */
  private safeEqual(expected: string, actual: string): boolean {
    const digest = (v: string) => createHash('sha256').update(v).digest();
    return timingSafeEqual(digest(expected), digest(actual));
  }
}
