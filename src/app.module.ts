import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { ConfigModule } from './config/config.module';
import { CredentialsModule } from './common/credentials/credentials.module';
import { RateLimitModule } from './common/rate-limit/rate-limit.module';
import { SessionEventsModule } from './common/session-events/session-events.module';
import { MailModule } from './mail/mail.module';
import { PrismaModule } from './prisma/prisma.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { AuthModule } from './auth/auth.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { UsersModule } from './users/users.module';
import { WhatsAppNumbersModule } from './whatsapp-numbers/whatsapp-numbers.module';
import { MediaModule } from './media/media.module';
import { redactMediaUrl } from './media/redact-media-url';
import { ConversationsModule } from './conversations/conversations.module';
import { MessagesModule } from './messages/messages.module';
import { AssignmentsModule } from './assignments/assignments.module';
import { LabelsModule } from './labels/labels.module';
import { SavedRepliesModule } from './saved-replies/saved-replies.module';
import { RealtimeModule } from './realtime/realtime.module';
import { QueuesModule } from './queues/queues.module';
import { HealthModule } from './health/health.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import type { Env } from './config/env.schema';

@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        pinoHttp: {
          level: config.get('NODE_ENV', { infer: true }) === 'production' ? 'info' : 'debug',
          transport:
            config.get('NODE_ENV', { infer: true }) === 'development'
              ? { target: 'pino-pretty', options: { singleLine: true } }
              : undefined,
          redact: ['req.headers.authorization', 'req.headers["x-unibox-webhook-secret"]'],
          autoLogging: { ignore: (req) => req.url === '/health' }, // asked every few seconds
          serializers: { req: redactMediaUrl },
        },
      }),
    }),
    PrismaModule,
    SessionEventsModule,
    CredentialsModule,
    RateLimitModule,
    MailModule,
    WhatsAppModule,
    QueuesModule,
    AuthModule,
    OrganizationsModule,
    UsersModule,
    WhatsAppNumbersModule,
    MediaModule,
    ConversationsModule,
    MessagesModule,
    AssignmentsModule,
    LabelsModule,
    SavedRepliesModule,
    RealtimeModule,
    WebhooksModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
