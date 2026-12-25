import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { EmbeddedSignupService } from './embedded-signup.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  imports: [ConversationsModule],
  providers: [
    WhatsAppNumbersService,
    EmbeddedSignupService,
    ThreeSixtyDialogOnboardingService,
    UnofficialOnboardingService,
    UnofficialHistorySyncService,
  ],
  controllers: [WhatsAppNumbersController],
  exports: [WhatsAppNumbersService, UnofficialOnboardingService],
})
export class WhatsAppNumbersModule {}
