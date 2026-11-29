import { Global, Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule, ConfigService } from '@nestjs/config';
import { ConfigController } from './config.controller';
import { envSchema, type Env } from './env.schema';

@Global()
@Module({
  imports: [
    NestConfigModule.forRoot({
      isGlobal: true,
      validate: (raw) => {
        const parsed = envSchema.safeParse(raw);
        if (!parsed.success) {
          const flat = parsed.error.flatten().fieldErrors;
          const msg = Object.entries(flat)
            .map(([k, v]) => `${k}: ${(v ?? []).join(', ')}`)
            .join('\n');
          throw new Error(`Invalid environment configuration:\n${msg}`);
        }
        return parsed.data;
      },
    }),
  ],
  controllers: [ConfigController],
  exports: [NestConfigModule],
})
export class ConfigModule {}

export type TypedConfigService = ConfigService<Env, true>;
