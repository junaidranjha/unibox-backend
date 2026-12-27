import { Module } from '@nestjs/common';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { FreeRepliesController } from './free-replies.controller';
import { FreeRepliesService } from './free-replies.service';

@Module({
  imports: [RealtimeModule],
  providers: [FreeRepliesService],
  controllers: [FreeRepliesController],
  exports: [FreeRepliesService],
})
export class FreeRepliesModule {}
