import { Module } from '@nestjs/common';
import { EmbeddedSignupService } from './embedded-signup.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  providers: [
    WhatsAppNumbersService,
    EmbeddedSignupService,
    ThreeSixtyDialogOnboardingService,
    UnofficialOnboardingService,
  ],
  controllers: [WhatsAppNumbersController],
  exports: [WhatsAppNumbersService],
})
export class WhatsAppNumbersModule {}
