import { Body, Controller, Delete, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { ConversationDto } from 'src/conversations/dto/conversation.dto';
import { SetReminderDto } from './dto/reminder.dto';
import { RemindersService } from './reminders.service';

/** Which chats have one: `GET /conversations?scope=reminders`. */
@ApiTags('conversations')
@Controller('conversations')
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}

  /** Set or move your reminder. A chat that nobody has becomes yours. */
  @Put(':id/reminder')
  set(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: SetReminderDto): Promise<ConversationDto> {
    return this.reminders.set(user, id, dto);
  }

  /** Whoever sees the chat may bring it back. */
  @Delete(':id/reminder')
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ConversationDto> {
    return this.reminders.remove(user, id);
  }
}
