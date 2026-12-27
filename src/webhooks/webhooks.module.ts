import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AlertsModule } from 'src/alerts/alerts.module';
import { ApprovedMessagesModule } from 'src/approved-messages/approved-messages.module';
import { AssignmentsModule } from 'src/assignments/assignments.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { FreeRepliesModule } from 'src/free-replies/free-replies.module';
import { MediaModule } from 'src/media/media.module';
import { NumberHoursModule } from 'src/number-hours/number-hours.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { WhatsAppNumbersModule } from 'src/whatsapp-numbers/whatsapp-numbers.module';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { WebhooksController } from './webhooks.controller';
import { AccountProcessor } from './account.processor';
import { HistoryProcessor } from './history.processor';
import { MediaProcessor } from './media.processor';
import { WebhookInboxService } from './webhook-inbox.service';
import { WebhookProcessor } from './webhooks.processor';
import { UnofficialWebhookController } from './unofficial-webhook.controller';

@Module({
  imports: [
    BullModule.registerQueue(
      { name: QUEUE_NAMES.WEBHOOK },
      { name: QUEUE_NAMES.HISTORY },
      { name: QUEUE_NAMES.ACCOUNT },
      { name: QUEUE_NAMES.MEDIA },
    ),
    AlertsModule,
    FreeRepliesModule,
    MediaModule,
    NumberHoursModule,
    ConversationsModule,
    AssignmentsModule,
    RealtimeModule,
    WhatsAppNumbersModule,
    ApprovedMessagesModule,
  ],
  controllers: [WebhooksController, UnofficialWebhookController],
  providers: [WebhookInboxService, WebhookProcessor, HistoryProcessor, AccountProcessor, MediaProcessor],
})
export class WebhooksModule {}
