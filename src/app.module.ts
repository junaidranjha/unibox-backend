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
import { AlertsModule } from './alerts/alerts.module';
import { AuthModule } from './auth/auth.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { UsersModule } from './users/users.module';
import { WhatsAppNumbersModule } from './whatsapp-numbers/whatsapp-numbers.module';
import { MediaModule } from './media/media.module';
import { withoutQuery } from './common/log-request';
import { ConversationsModule } from './conversations/conversations.module';
import { MessagesModule } from './messages/messages.module';
import { NewChatsModule } from './new-chats/new-chats.module';
import { NumberHoursModule } from './number-hours/number-hours.module';
import { RemindersModule } from './reminders/reminders.module';
import { FirstStepsModule } from './first-steps/first-steps.module';
import { AssignmentsModule } from './assignments/assignments.module';
import { LabelsModule } from './labels/labels.module';
import { SavedRepliesModule } from './saved-replies/saved-replies.module';
import { ApprovedMessagesModule } from './approved-messages/approved-messages.module';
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
          serializers: { req: withoutQuery },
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
    AlertsModule,
    MediaModule,
    ConversationsModule,
    MessagesModule,
    NewChatsModule,
    NumberHoursModule,
    RemindersModule,
    FirstStepsModule,
    AssignmentsModule,
    LabelsModule,
    SavedRepliesModule,
    ApprovedMessagesModule,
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
