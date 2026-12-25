import { Module } from '@nestjs/common';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { LabelsController } from './labels.controller';
import { LabelsService } from './labels.service';

@Module({
  imports: [ConversationsModule],
  providers: [LabelsService],
  controllers: [LabelsController],
})
export class LabelsModule {}
