import { Module } from '@nestjs/common';
import { MediaModule } from 'src/media/media.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { NotesService } from './notes.service';

@Module({
  imports: [MediaModule, RealtimeModule],
  providers: [ConversationsService, NotesService],
  controllers: [ConversationsController],
  exports: [ConversationsService],
})
export class ConversationsModule {}
