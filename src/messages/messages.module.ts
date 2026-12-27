import { Module } from '@nestjs/common';
import { ApprovedMessagesModule } from 'src/approved-messages/approved-messages.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { MediaModule } from 'src/media/media.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { WhatsAppNumbersModule } from 'src/whatsapp-numbers/whatsapp-numbers.module';
import { ApprovedSendingService } from './approved-sending.service';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { ReactionsService } from './reactions.service';

@Module({
  imports: [ApprovedMessagesModule, ConversationsModule, MediaModule, RealtimeModule, WhatsAppNumbersModule],
  providers: [ApprovedSendingService, MessagesService, ReactionsService],
  controllers: [MessagesController],
  exports: [ApprovedSendingService, MessagesService],
})
export class MessagesModule {}
