import { Body, Controller, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { MessagesService } from './messages.service';
import { MessageDto, SendMessageDto } from 'src/conversations/dto/conversation.dto';

@ApiTags('messages')
@Controller('conversations/:id/messages')
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  @Post()
  send(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Body() dto: SendMessageDto,
  ): Promise<MessageDto> {
    return this.messages.send(user, conversationId, dto);
  }
}
