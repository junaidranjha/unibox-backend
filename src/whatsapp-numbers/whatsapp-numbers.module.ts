import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { FreeRepliesModule } from 'src/free-replies/free-replies.module';
import { MediaModule } from 'src/media/media.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { EmbeddedSignupService } from './embedded-signup.service';
import { MetaLinkCheckService } from './meta-link-check.service';
import { NumberBlocksService } from './number-blocks.service';
import { NumberEmailsService } from './number-emails.service';
import { NumberOutagesService } from './number-outages.service';
import { NumberTestsService } from './number-tests.service';
import { PhoneAppService } from './phone-app.service';
import { PhoneImportService } from './phone-import.service';
import { QuietNumbersService } from './quiet-numbers.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

@Module({
  imports: [ConversationsModule, FreeRepliesModule, MediaModule, RealtimeModule],
  providers: [
    WhatsAppNumbersService,
    EmbeddedSignupService,
    MetaLinkCheckService,
    NumberBlocksService,
    NumberEmailsService,
    NumberOutagesService,
    NumberTestsService,
    PhoneAppService,
    PhoneImportService,
    QuietNumbersService,
    ThreeSixtyDialogOnboardingService,
    UnofficialOnboardingService,
    UnofficialHistorySyncService,
  ],
  controllers: [WhatsAppNumbersController],
  exports: [
    WhatsAppNumbersService,
    NumberBlocksService,
    UnofficialOnboardingService,
    PhoneAppService,
    PhoneImportService,
  ],
})
export class WhatsAppNumbersModule {}
