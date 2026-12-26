import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { MediaModule } from 'src/media/media.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { EmbeddedSignupService } from './embedded-signup.service';
import { PhoneAppService } from './phone-app.service';
import { PhoneImportService } from './phone-import.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  imports: [ConversationsModule, MediaModule, RealtimeModule],
  providers: [
    WhatsAppNumbersService,
    EmbeddedSignupService,
    PhoneAppService,
    PhoneImportService,
    ThreeSixtyDialogOnboardingService,
    UnofficialOnboardingService,
    UnofficialHistorySyncService,
  ],
  controllers: [WhatsAppNumbersController],
  exports: [WhatsAppNumbersService, UnofficialOnboardingService, PhoneAppService, PhoneImportService],
})
export class WhatsAppNumbersModule {}
