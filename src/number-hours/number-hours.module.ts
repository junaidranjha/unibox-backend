import { Module } from '@nestjs/common';
import { MessagesModule } from 'src/messages/messages.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { AutoMessagesService } from './auto-messages.service';
import { NumberHoursController } from './number-hours.controller';
import { NumberHoursService } from './number-hours.service';

@Module({
  imports: [MessagesModule, RealtimeModule],
  providers: [NumberHoursService, AutoMessagesService],
  controllers: [NumberHoursController],
  exports: [AutoMessagesService],
})
export class NumberHoursModule {}
