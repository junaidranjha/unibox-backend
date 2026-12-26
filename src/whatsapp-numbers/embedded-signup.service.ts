import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';

interface TokenExchangeResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
}

@Injectable()
export class EmbeddedSignupService {
  private readonly logger = new Logger(EmbeddedSignupService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  /**
   * Full Embedded Signup exchange: short-lived auth code → business access
   * token → check that the token gives access to this phone number → subscribe
   * the app to the WABA → persist a WhatsAppNumber row ready for use.
   *
   * The IDs come from the browser, so nothing may depend on them before the check. Subscribing comes
   * after the conflict check: from then on the customer's messages reach us.
   */
  async connect(params: {
    organizationId: string;
    code: string;
    wabaId: string;
    phoneNumberId: string;
  }): Promise<WhatsAppNumberDto> {
    this.assertEnabled();

    const accessToken = await this.exchangeCode(params.code);
    const phone = await this.whatsapp.findMetaPhone(params.wabaId, params.phoneNumberId, accessToken);
    // Only without META_APP_SECRET, and assertEnabled refuses that.
    if (!phone) throw new InternalServerErrorException('The phone number was not checked with Meta');
    await this.numbers.assertNotConnected(phone.id);
    await this.subscribeWaba(params.wabaId, accessToken);

    return this.numbers.create(params.organizationId, {
      phoneNumberId: phone.id,
      wabaId: params.wabaId,
      displayPhone: phone.displayPhone,
      displayName: phone.verifiedName || phone.displayPhone,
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
}
