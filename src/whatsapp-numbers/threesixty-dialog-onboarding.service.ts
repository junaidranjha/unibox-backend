import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WhatsAppProvider } from '@prisma/client';
import { parseSecretList, type Env } from 'src/config/env.schema';
import { describeRefusal } from 'src/whatsapp/send-error';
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

/** A channel in the Partner API. Field names were read in the docs on 2026-12-26, not tried. */
interface Channel {
  id: string;
  client?: { partner_payload?: string };
  setup_info?: {
    phone_number?: string;
    phone_name?: string;
  };
  waba_account?: { external_id?: string };
  meta_phone_number_id?: string; // not in the docs: ask 360dialog where to read it
}

/**
 * 360dialog "Integrated Onboarding" — the OAuth-style flow.
 *
 * 1. getOnboardingUrl(): build the hosted hub URL the customer is redirected to. Its `partner` value
 *    is our workspace, and 360dialog stores it on the customer's account there.
 * 2. Customer completes WhatsApp signup inside 360dialog's hosted flow.
 * 3. 360dialog redirects back with ?client=<id>&channels=["<channelId>"].
 * 4. connect(): using PARTNER credentials, read the channel, check that its account carries this
 *    workspace, generate a channel API key, point the channel webhook at ingeniousTrio, and persist
 *    the number.
 *
 * The partner credentials open every customer's channel and the channel id comes from the browser, so
 * the check in step 4 is what keeps customers apart.
 */
@Injectable()
export class ThreeSixtyDialogOnboardingService {
  private readonly logger = new Logger(ThreeSixtyDialogOnboardingService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
  ) {}

  getOnboardingUrl(organizationId: string, redirectUrl: string): string {
    this.assertEnabled();
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    // https://docs.360dialog.com/partner/onboarding/integrated-onboarding/using-direct-link
    const url = new URL(`https://app.360dialog.com/onboarding/${encodeURIComponent(partnerId)}`);
    url.searchParams.set('redirect_url', redirectUrl);
    url.searchParams.set('partner', organizationId);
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
    const channel = await this.getChannel(params.channelId, partnerToken);
    if (channel?.client?.partner_payload !== params.organizationId) {
      this.logger.warn(`Refused 360dialog channel ${params.channelId}: not onboarded by ${params.organizationId}`);
      throw new ForbiddenException(
        '360dialog did not link this number to your workspace. Start again with "Connect with 360dialog".',
      );
    }
    // Incoming messages are matched by Meta's ID, so without it the number would never receive one.
    const phoneNumberId = channel.meta_phone_number_id;
    const displayPhone = channel.setup_info?.phone_number;
    if (!phoneNumberId || !displayPhone) {
      this.logger.error(`360dialog channel ${params.channelId} has no Meta phone number ID or no phone number`);
      throw new BadRequestException('360dialog did not say which phone number this is. Contact support.');
    }
    await this.numbers.assertNotConnected(phoneNumberId);
    await this.numbers.assertPhoneIsNew(params.organizationId, displayPhone);

    const { api_key } = await this.generateChannelApiKey(params.channelId, partnerToken);
    await this.setChannelWebhook(api_key);

    return this.numbers.create(params.organizationId, {
      provider: WhatsAppProvider.THREESIXTYDIALOG,
      externalId: params.channelId,
      phoneNumberId,
      wabaId: channel.waba_account?.external_id,
      displayPhone,
      displayName: channel.setup_info?.phone_name || displayPhone,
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
      this.logger.error(`Partner token failed: ${describeRefusal(res.status, await res.text()).log}`);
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
      `${hub}/api/v2/partners/${partnerId}/channels/${encodeURIComponent(channelId)}/api_keys`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${partnerToken}`, 'Content-Type': 'application/json' },
      },
    );
    if (!res.ok) {
      this.logger.error(`API key generation failed: ${describeRefusal(res.status, await res.text()).log}`);
      throw new BadRequestException('Could not generate 360dialog API key');
    }
    return (await res.json()) as GenerateApiKeyResponse;
  }

  private async getChannel(channelId: string, partnerToken: string): Promise<Channel | undefined> {
    const hub = this.config.get('THREESIXTY_HUB_BASE', { infer: true });
    const partnerId = this.config.get('THREESIXTY_PARTNER_ID', { infer: true });
    const url = new URL(`${hub}/api/v2/partners/${partnerId}/channels`);
    url.searchParams.set('filters', JSON.stringify({ id: channelId }));
    const res = await fetch(url, { headers: { Authorization: `Bearer ${partnerToken}` } });
    if (!res.ok) {
      this.logger.error(`Channel lookup failed: ${describeRefusal(res.status, await res.text()).log}`);
      throw new BadRequestException('Could not read this number from 360dialog. Try again.');
    }
    const { partner_channels } = (await res.json()) as { partner_channels?: Channel[] };
    return partner_channels?.find((c) => c.id === channelId);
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
      this.logger.warn(`Webhook set failed: ${describeRefusal(res.status, await res.text()).log}`);
    }
  }
}
