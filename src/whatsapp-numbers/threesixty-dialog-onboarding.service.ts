import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WhatsAppProvider } from '@prisma/client';
import { parseSecretList, type Env } from 'src/config/env.schema';
import { THREESIXTY_WEBHOOK_SECRET_HEADER } from 'src/whatsapp/whatsapp.service';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';

interface PartnerTokenResponse {
  access_token: string;
  expires_in?: number;
}

interface GenerateApiKeyResponse {
  api_key: string;
  address?: string;
}

interface ChannelDetails {
  // 360dialog channel/setup fields. Names are version-sensitive — adjust to
  // match your Partner Hub API response if they differ.
  setup_info?: {
    phone_number?: string;
    phone_name?: string;
  };
  phone_number?: string;
  waba_account?: { external_id?: string; id?: string };
  meta_phone_number_id?: string;
}

/**
 * 360dialog "Integrated Onboarding" — the OAuth-style flow.
 *
 * 1. getOnboardingUrl(): build the hosted hub URL the customer is redirected to.
 * 2. Customer completes WhatsApp signup inside 360dialog's hosted flow.
 * 3. 360dialog redirects back with ?client=<id>&channels=["<channelId>"].
 * 4. connect(): using PARTNER credentials, generate a channel API key, read the
 *    number details, point the channel webhook at ingeniousTrio, and persist the number.
 */
@Injectable()
export class ThreeSixtyDialogOnboardingService {
  private readonly logger = new Logger(ThreeSixtyDialogOnboardingService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
  ) {}

  getOnboardingUrl(redirectUrl: string): string {
    this.assertEnabled();
    const hub = this.config.get('THREESIXTY_HUB_BASE', { infer: true });
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    // TODO: confirm the current hosted-onboarding path for your Partner Hub.
    const url = new URL(`${hub}/dashboard/app/${partnerId}/permissions`);
    url.searchParams.set('redirect_url', redirectUrl);
    return url.toString();
  }

  async connect(params: {
    organizationId: string;
    channelId: string;
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();
    // Without the secret every inbound event would be rejected, so refuse before creating anything.
    if (this.config.get('NODE_ENV', { infer: true }) === 'production' && !this.webhookSecret) {
      throw new ServiceUnavailableException(
        'THREESIXTY_WEBHOOK_SECRET must be set before connecting 360dialog numbers',
      );
    }

    const partnerToken = await this.getPartnerToken();
    const { api_key } = await this.generateChannelApiKey(params.channelId, partnerToken);
    const details = await this.getChannelDetails(params.channelId, partnerToken);
    await this.setChannelWebhook(api_key);

    const displayPhone = details.setup_info?.phone_number ?? details.phone_number ?? params.channelId;
    const displayName = details.setup_info?.phone_name ?? displayPhone;
    const wabaId = details.waba_account?.external_id ?? details.waba_account?.id ?? '';
    const phoneNumberId = details.meta_phone_number_id ?? params.channelId;

    return this.numbers.create(params.organizationId, {
      provider: WhatsAppProvider.THREESIXTYDIALOG,
      externalId: params.channelId,
      phoneNumberId,
      wabaId,
      displayPhone,
      displayName,
      accessToken: api_key, // D360-API-KEY used for sends
    });
  }

  private assertEnabled(): void {
    if (!this.config.get('THREESIXTY_ONBOARDING_ENABLED', { infer: true })) {
      throw new ServiceUnavailableException('360dialog onboarding is disabled');
    }
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    const username = this.config.get('THREESIXTY_PARTNER_USERNAME', { infer: true });
    const password = this.config.get('THREESIXTY_PARTNER_PASSWORD', { infer: true });
    if (!partnerId || !username || !password) {
      throw new InternalServerErrorException(
        'THREESIXTY_PARTNER_ID/USERNAME/PASSWORD must be set when onboarding is enabled',
      );
    }
  }

  /** The current secret; later entries are old ones still accepted during a rotation. */
  private get webhookSecret(): string | undefined {
    return parseSecretList(this.config.get('THREESIXTY_WEBHOOK_SECRET', { infer: true }))[0];
  }

  private async getPartnerToken(): Promise<string> {
    const hub = this.config.get('THREESIXTY_HUB_BASE', { infer: true });
    const res = await fetch(`${hub}/api/v2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: this.config.get('THREESIXTY_PARTNER_USERNAME', { infer: true }),
        password: this.config.get('THREESIXTY_PARTNER_PASSWORD', { infer: true }),
      }),
    });
    if (!res.ok) {
      this.logger.error(`Partner token failed: ${res.status} ${await res.text()}`);
      throw new BadRequestException('Could not authenticate with 360dialog');
    }
    const data = (await res.json()) as PartnerTokenResponse;
    return data.access_token;
  }

  private async generateChannelApiKey(
    channelId: string,
    partnerToken: string,
  ): Promise<GenerateApiKeyResponse> {
    const hub = this.config.get('THREESIXTY_HUB_BASE', { infer: true });
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    const res = await fetch(
      `${hub}/api/v2/partners/${partnerId}/channels/${channelId}/api_keys`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${partnerToken}`, 'Content-Type': 'application/json' },
      },
    );
    if (!res.ok) {
      this.logger.error(`API key generation failed: ${res.status} ${await res.text()}`);
      throw new BadRequestException('Could not generate 360dialog API key');
    }
    return (await res.json()) as GenerateApiKeyResponse;
  }

  private async getChannelDetails(channelId: string, partnerToken: string): Promise<ChannelDetails> {
    const hub = this.config.get('THREESIXTY_HUB_BASE', { infer: true });
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    const res = await fetch(`${hub}/api/v2/partners/${partnerId}/channels/${channelId}`, {
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    if (!res.ok) {
      this.logger.warn(`Channel details failed: ${res.status} — proceeding with fallbacks`);
      return {};
    }
    return (await res.json()) as ChannelDetails;
  }

  /**
   * Point this channel's webhook at ingeniousTrio so inbound messages flow in. 360dialog does not sign
   * events; it sends back the custom headers registered here, which is how we authenticate it.
   */
  private async setChannelWebhook(apiKey: string): Promise<void> {
    const apiBase = this.config.get('THREESIXTY_API_BASE', { infer: true });
    const appUrl = this.config.get('APP_URL', { infer: true });
    const secret = this.webhookSecret;
    const res = await fetch(`${apiBase}/v1/configs/webhook`, {
      method: 'POST',
      headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `${appUrl.replace(/\/+$/, '')}/webhooks/whatsapp`,
        ...(secret ? { headers: { [THREESIXTY_WEBHOOK_SECRET_HEADER]: secret } } : {}),
      }),
    });
    if (!res.ok) {
      // Non-fatal: the number still connects; webhook can be set later in the hub.
      this.logger.warn(`Webhook set failed: ${res.status} ${await res.text()}`);
    }
  }
}
