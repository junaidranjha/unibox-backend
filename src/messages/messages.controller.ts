import {
  Body,
  Controller,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { MessagesService } from './messages.service';
import { MAX_UPLOAD_BYTES, type UploadedFile as SentFile } from './outgoing-file';
import { MessageDto, SendMediaDto, SendMessageDto } from 'src/conversations/dto/conversation.dto';

@ApiTags('messages')
@Controller('conversations/:id/messages')
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  /** The answer may have status FAILED with a reason: the message is stored either way. */
  @Post()
  send(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Body() dto: SendMessageDto,
  ): Promise<MessageDto> {
    return this.messages.send(user, conversationId, dto);
  }

  @Post('media')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4 } }),
  )
  sendMedia(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @UploadedFile() file: SentFile | undefined,
    @Body() dto: SendMediaDto,
  ): Promise<MessageDto> {
    return this.messages.sendMedia(user, conversationId, file, dto);
  }

  @Post(':messageId/retry')
  retry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Param('messageId') messageId: string,
  ): Promise<MessageDto> {
    return this.messages.retry(user, conversationId, messageId);
  }
}
