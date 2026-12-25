import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AssignmentsModule } from 'src/assignments/assignments.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { WhatsAppNumbersModule } from 'src/whatsapp-numbers/whatsapp-numbers.module';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { WebhooksController } from './webhooks.controller';
import { WebhookProcessor } from './webhooks.processor';
import { UnofficialWebhookController } from './unofficial-webhook.controller';

@Module({
  imports: [
    BullModule.registerQueue({ name: QUEUE_NAMES.WEBHOOK }),
    ConversationsModule,
    AssignmentsModule,
    RealtimeModule,
    WhatsAppNumbersModule,
  ],
  controllers: [WebhooksController, UnofficialWebhookController],
  providers: [WebhookProcessor],
})
export class WebhooksModule {}
