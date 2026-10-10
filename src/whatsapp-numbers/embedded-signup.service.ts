import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';

interface TokenExchangeResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
}

interface MetaPhoneNumber {
  id: string;
  display_phone_number: string;
  verified_name: string;
}

@Injectable()
export class EmbeddedSignupService {
  private readonly logger = new Logger(EmbeddedSignupService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
  ) {}

  /**
   * Full Embedded Signup exchange: short-lived auth code → business access
   * token → subscribe the app to the WABA → fetch the connected phone number
   * → persist a WhatsAppNumber row ready for use.
   */
  async connect(params: {
    organizationId: string;
    code: string;
    wabaId: string;
    phoneNumberId: string;
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();

    const accessToken = await this.exchangeCode(params.code);
    await this.subscribeWaba(params.wabaId, accessToken);
    const phone = await this.fetchPhoneNumber(params.phoneNumberId, accessToken);

    return this.numbers.create(params.organizationId, {
      phoneNumberId: phone.id,
      wabaId: params.wabaId,
      displayPhone: phone.display_phone_number,
      displayName: phone.verified_name ?? phone.display_phone_number,
      accessToken,
    });
  }

  private assertEnabled(): void {
    if (!this.config.get('EMBEDDED_SIGNUP_ENABLED', { infer: true })) {
      throw new ServiceUnavailableException('Embedded Signup is disabled');
    }
    const appId = this.config.get('META_APP_ID', { infer: true });
    const appSecret = this.config.get('META_APP_SECRET', { infer: true });
    if (!appId || !appSecret) {
      throw new InternalServerErrorException(
        'META_APP_ID and META_APP_SECRET must be set when EMBEDDED_SIGNUP_ENABLED=true',
      );
    }
  }

  private async exchangeCode(code: string): Promise<string> {
    const graphUrl = this.config.get('META_GRAPH_API_URL', { infer: true });
    const appId = this.config.get('META_APP_ID', { infer: true });
    const appSecret = this.config.get('META_APP_SECRET', { infer: true });

    const url = new URL(`${graphUrl}/oauth/access_token`);
    url.searchParams.set('client_id', appId);
    url.searchParams.set('client_secret', appSecret);
    url.searchParams.set('code', code);

    const res = await fetch(url.toString());
    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`Token exchange failed: ${res.status} ${body}`);
      throw new BadRequestException('Could not complete sign-in with Meta');
    }
    const data = (await res.json()) as TokenExchangeResponse;
    return data.access_token;
  }

  private async subscribeWaba(wabaId: string, accessToken: string): Promise<void> {
    const graphUrl = this.config.get('META_GRAPH_API_URL', { infer: true });
    const res = await fetch(`${graphUrl}/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`WABA subscribe failed: ${res.status} ${body}`);
      throw new BadRequestException('Could not subscribe to WhatsApp webhooks');
    }
  }

  private async fetchPhoneNumber(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<MetaPhoneNumber> {
    const graphUrl = this.config.get('META_GRAPH_API_URL', { infer: true });
    const res = await fetch(
      `${graphUrl}/${phoneNumberId}?fields=id,display_phone_number,verified_name`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`Phone fetch failed: ${res.status} ${body}`);
      throw new BadRequestException('Could not read phone number details');
    }
    return (await res.json()) as MetaPhoneNumber;
  }
}
