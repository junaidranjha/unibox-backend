import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { PhoneAppService } from './phone-app.service';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';

@Injectable()
export class EmbeddedSignupService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly numbers: WhatsAppNumbersService,
    private readonly whatsapp: WhatsAppService,
    private readonly phoneApp: PhoneAppService,
  ) {}

  /**
   * Full Embedded Signup exchange: short-lived auth code → business access
   * token → check that the token gives access to this phone number → persist a
   * WhatsAppNumber row → subscribe the app to the WABA.
   *
   * The IDs come from the browser, so nothing may depend on them before the check. Subscribing comes
   * last: from then on the customer's messages reach us, and `create` may still refuse the number.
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
    await this.assertNotOnPhoneApp(phone.id, accessToken);
    const number = await this.numbers.create(params.organizationId, {
      phoneNumberId: phone.id,
      wabaId: params.wabaId,
      displayPhone: phone.displayPhone,
      displayName: phone.verifiedName || phone.displayPhone,
      accessToken,
    });
    const saved = await this.numbers.getEntity(params.organizationId, number.id);
    try {
      await this.subscribeWaba(params.wabaId, accessToken);
      await this.numbers.getEntity(params.organizationId, number.id); // nobody deleted it meanwhile
    } catch (err) {
      await this.numbers.remove(params.organizationId, number.id).catch((e: unknown) => {
        if (!(e instanceof NotFoundException)) throw e;
      });
      // Meta may have started all the same.
      void this.phoneApp.stopAfterDelete([saved]);
      throw err;
    }
    return number;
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
    try {
      return await this.whatsapp.exchangeMetaCode(code);
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      throw new BadRequestException('Could not complete sign-in with Meta');
    }
  }

  /** Such a number has its own way in, with its own setting: see PhoneAppService. */
  private async assertNotOnPhoneApp(phoneNumberId: string, accessToken: string): Promise<void> {
    let isOnPhone: boolean;
    try {
      isOnPhone = await this.whatsapp.worksNextToPhoneApp(phoneNumberId, accessToken);
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      throw new BadRequestException('Meta did not confirm that this number is yours. Nothing was connected.');
    }
    if (isOnPhone) {
      throw new BadRequestException(
        'This number is used in the WhatsApp Business app on a phone, so it cannot be connected this way. Nothing was connected.',
      );
    }
  }

  private async subscribeWaba(wabaId: string, accessToken: string): Promise<void> {
    try {
      await this.whatsapp.subscribeToMeta(wabaId, accessToken);
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      throw new BadRequestException('Could not subscribe to WhatsApp webhooks');
    }
  }
}
