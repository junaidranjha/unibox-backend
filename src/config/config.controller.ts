import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Public } from 'src/common/decorators/public.decorator';
import { alertEmailsOn, mailWorks } from 'src/mail/mail.service';
import { coexistenceWorks } from 'src/whatsapp-numbers/phone-app.service';
import type { Env } from './env.schema';

export interface PublicConfigDto {
  defaultProvider: 'meta' | '360dialog';
  embeddedSignup: {
    enabled: boolean;
    metaAppId: string;
    graphApiVersion: string;
  };
  /** Adding a number with IDs and a token from Meta. */
  metaDetails: {
    enabled: boolean;
  };
  /** Numbers that stay in the WhatsApp Business app on the phone. */
  coexistence: {
    enabled: boolean;
  };
  approvedMessages: {
    enabled: boolean;
  };
  /** Answering one message, and reacting. */
  replyTools: {
    enabled: boolean;
  };
  /** Chats with customers who hide their phone number. */
  hiddenNumbers: {
    enabled: boolean;
  };
  threeSixtyDialog: {
    enabled: boolean;
  };
  unofficial: {
    enabled: boolean;
  };
  passwordReset: {
    enabled: boolean;
  };
  /** Emails about numbers that stopped working. */
  alertEmails: {
    enabled: boolean;
  };
  publicSignup: {
    enabled: boolean;
    /** Null: there is nowhere to ask for it. */
    earlyAccessUrl: string | null;
  };
  /** Welcome and away messages. */
  autoMessages: {
    enabled: boolean;
  };
}

@ApiTags('config')
@Controller('config')
export class ConfigController {
  constructor(private readonly config: ConfigService<Env, true>) {}

  @Public()
  @Get()
  getPublicConfig(): PublicConfigDto {
    const url = this.config.get('META_GRAPH_API_URL', { infer: true });
    const version = url.split('/').pop() ?? 'v26.0';
    return {
      defaultProvider: this.config.get('WHATSAPP_PROVIDER', { infer: true }),
      embeddedSignup: {
        enabled: this.config.get('EMBEDDED_SIGNUP_ENABLED', { infer: true }),
        metaAppId: this.config.get('META_APP_ID', { infer: true }),
        graphApiVersion: version,
      },
      metaDetails: { enabled: this.config.get('META_DETAILS_ENABLED', { infer: true }) },
      coexistence: { enabled: coexistenceWorks(this.config) },
      approvedMessages: { enabled: this.config.get('APPROVED_MESSAGES_ENABLED', { infer: true }) },
      replyTools: { enabled: this.config.get('REPLY_TOOLS_ENABLED', { infer: true }) },
      hiddenNumbers: { enabled: this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true }) },
      threeSixtyDialog: {
        enabled: this.config.get('THREESIXTY_ONBOARDING_ENABLED', { infer: true }),
      },
      unofficial: {
        // Off unless switched on, and then only with a gateway configured or the dev stub on.
        enabled:
          this.config.get('UNOFFICIAL_ENABLED', { infer: true }) &&
          (!!this.config.get('UNOFFICIAL_GATEWAY_URL', { infer: true }) ||
            (this.config.get('UNOFFICIAL_GATEWAY_STUB', { infer: true }) &&
              this.config.get('NODE_ENV', { infer: true }) !== 'production')),
      },
      passwordReset: { enabled: mailWorks(this.config) },
      alertEmails: { enabled: alertEmailsOn(this.config) },
      publicSignup: {
        enabled: this.config.get('PUBLIC_SIGNUP_ENABLED', { infer: true }),
        earlyAccessUrl: this.config.get('EARLY_ACCESS_URL', { infer: true }) || null,
      },
      autoMessages: { enabled: this.config.get('AUTO_MESSAGES_ENABLED', { infer: true }) },
    };
  }
}
