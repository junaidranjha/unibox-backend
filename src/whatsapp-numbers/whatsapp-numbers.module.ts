import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { EmbeddedSignupService } from './embedded-signup.service';
import { HistorySyncProcessor } from './history-sync.processor';
import { HistorySyncService } from './history-sync.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  imports: [
    // HistorySyncService needs to enqueue backfill jobs (controller re-arm path) and the
    // processor consumes them; both live in this module.
    BullModule.registerQueue({ name: QUEUE_NAMES.HISTORY_SYNC }),
    ConversationsModule,
    RealtimeModule,
  ],
  providers: [
    WhatsAppNumbersService,
    EmbeddedSignupService,
    ThreeSixtyDialogOnboardingService,
    UnofficialOnboardingService,
    HistorySyncService,
    HistorySyncProcessor,
  ],
  controllers: [WhatsAppNumbersController],
  exports: [WhatsAppNumbersService],
})
export class WhatsAppNumbersModule {}
