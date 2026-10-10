import { Module } from '@nestjs/common';
import { EmbeddedSignupService } from './embedded-signup.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  providers: [WhatsAppNumbersService, EmbeddedSignupService, ThreeSixtyDialogOnboardingService],
  controllers: [WhatsAppNumbersController],
  exports: [WhatsAppNumbersService],
})
export class WhatsAppNumbersModule {}
