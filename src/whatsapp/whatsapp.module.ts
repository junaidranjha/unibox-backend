import { Global, Module } from '@nestjs/common';
import { MetaCloudProvider } from './providers/meta-cloud.provider';
import { ThreeSixtyDialogProvider } from './providers/threesixty-dialog.provider';
import { UnofficialProvider } from './providers/unofficial.provider';
import { WhatsAppService } from './whatsapp.service';

@Global()
@Module({
  providers: [MetaCloudProvider, ThreeSixtyDialogProvider, UnofficialProvider, WhatsAppService],
  exports: [WhatsAppService],
})
export class WhatsAppModule {}
