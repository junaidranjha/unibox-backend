import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AssignmentsModule } from 'src/assignments/assignments.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { WebhooksController } from './webhooks.controller';
import { WebhookProcessor } from './webhooks.processor';
import { UnofficialWebhookController } from './unofficial-webhook.controller';

@Module({
  imports: [
    // The processor enqueues Chapter 9 backfill jobs onto HISTORY_SYNC on first `session.status=ready`,
    // so this module must have access to that queue as well as its own WEBHOOK queue.
    BullModule.registerQueue({ name: QUEUE_NAMES.WEBHOOK }, { name: QUEUE_NAMES.HISTORY_SYNC }),
    ConversationsModule,
    AssignmentsModule,
    RealtimeModule,
  ],
  controllers: [WebhooksController, UnofficialWebhookController],
  providers: [WebhookProcessor],
})
export class WebhooksModule {}
