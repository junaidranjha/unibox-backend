import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';

@Module({
  imports: [ConversationsModule, RealtimeModule],
  providers: [MessagesService],
  controllers: [MessagesController],
})
export class MessagesModule {}
