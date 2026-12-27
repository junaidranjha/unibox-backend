import { Module } from '@nestjs/common';
import { ApprovedMessagesModule } from 'src/approved-messages/approved-messages.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { MessagesModule } from 'src/messages/messages.module';
import { NewChatsController } from './new-chats.controller';
import { NewChatsService } from './new-chats.service';

@Module({
  imports: [ApprovedMessagesModule, ConversationsModule, MessagesModule],
  providers: [NewChatsService],
  controllers: [NewChatsController],
})
export class NewChatsModule {}
