import { Module } from '@nestjs/common';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { WhatsAppNumbersModule } from 'src/whatsapp-numbers/whatsapp-numbers.module';
import { ApprovedMessagesController, ApprovedMessagesSwitch } from './approved-messages.controller';
import { ApprovedMessagesService } from './approved-messages.service';
import { ApprovedSyncService } from './approved-sync.service';

@Module({
  imports: [RealtimeModule, WhatsAppNumbersModule],
  providers: [ApprovedMessagesService, ApprovedSyncService, ApprovedMessagesSwitch],
  controllers: [ApprovedMessagesController],
  exports: [ApprovedSyncService],
})
export class ApprovedMessagesModule {}
