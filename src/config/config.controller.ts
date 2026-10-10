import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Public } from 'src/common/decorators/public.decorator';
import type { Env } from './env.schema';

export interface PublicConfigDto {
  defaultProvider: 'meta' | '360dialog';
  embeddedSignup: {
    enabled: boolean;
    metaAppId: string;
    graphApiVersion: string;
  };
  threeSixtyDialog: {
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
    const version = url.split('/').pop() ?? 'v20.0';
    return {
      defaultProvider: this.config.get('WHATSAPP_PROVIDER', { infer: true }),
      embeddedSignup: {
        enabled: this.config.get('EMBEDDED_SIGNUP_ENABLED', { infer: true }),
        metaAppId: this.config.get('META_APP_ID', { infer: true }),
        graphApiVersion: version,
      },
      threeSixtyDialog: {
        enabled: this.config.get('THREESIXTY_ONBOARDING_ENABLED', { infer: true }),
      },
    };
  }
}
