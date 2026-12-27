import { Module } from '@nestjs/common';
import { AlertsModule } from 'src/alerts/alerts.module';
import { ConversationsModule } from 'src/conversations/conversations.module';
import { ReminderEmailsService } from './reminder-emails.service';
import { RemindersController } from './reminders.controller';
import { RemindersService } from './reminders.service';

@Module({
  imports: [AlertsModule, ConversationsModule],
  providers: [RemindersService, ReminderEmailsService],
  controllers: [RemindersController],
})
export class RemindersModule {}
