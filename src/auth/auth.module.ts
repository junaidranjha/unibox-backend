import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import type { Env } from 'src/config/env.schema';
import { QueuesModule } from 'src/queues/queues.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailAddressService } from './email-address.service';
import { PasswordResetProcessor } from './password-reset.processor';
import { PasswordResetService } from './password-reset.service';
import { JwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [
    QueuesModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        secret: config.get('JWT_ACCESS_SECRET', { infer: true }),
        signOptions: { expiresIn: config.get('JWT_ACCESS_TTL', { infer: true }) },
      }),
    }),
  ],
  providers: [AuthService, EmailAddressService, PasswordResetService, PasswordResetProcessor, JwtStrategy],
  controllers: [AuthController],
  exports: [AuthService, EmailAddressService, JwtModule, PassportModule],
})
export class AuthModule {}
