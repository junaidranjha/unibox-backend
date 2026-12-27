import { Module } from '@nestjs/common';
import { AlertsModule } from 'src/alerts/alerts.module';
import { MediaModule } from 'src/media/media.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { ImportedChatsService } from './imported-chats.service';
import { NotesService } from './notes.service';

@Module({
  imports: [AlertsModule, MediaModule, RealtimeModule],
  providers: [ConversationsService, ImportedChatsService, NotesService],
  controllers: [ConversationsController],
  exports: [ConversationsService, ImportedChatsService],
})
export class ConversationsModule {}
