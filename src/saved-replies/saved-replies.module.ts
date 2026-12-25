import { Module } from '@nestjs/common';
import { SavedRepliesController } from './saved-replies.controller';
import { SavedRepliesService } from './saved-replies.service';

@Module({
  providers: [SavedRepliesService],
  controllers: [SavedRepliesController],
})
export class SavedRepliesModule {}
