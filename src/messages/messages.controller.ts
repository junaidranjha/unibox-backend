import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  UseGuards,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApprovedForChatDto, SendApprovedDto } from 'src/approved-messages/approved-message.dto';
import { ApprovedMessagesSwitch } from 'src/approved-messages/approved-messages.controller';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ApprovedSendingService } from './approved-sending.service';
import { MessagesService } from './messages.service';
import { ReactionsService } from './reactions.service';
import { MAX_UPLOAD_BYTES, type UploadedFile as SentFile } from './outgoing-file';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { ConversationDto, MessageDto, ReactDto, SendMediaDto, SendMessageDto } from 'src/conversations/dto/conversation.dto';

@ApiTags('messages')
@Controller('conversations/:id/messages')
export class MessagesController {
  constructor(
    private readonly messages: MessagesService,
    private readonly approved: ApprovedSendingService,
    private readonly reactions: ReactionsService,
    private readonly conversations: ConversationsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** The answer may have status FAILED with a reason: the message is stored either way. */
  @Post()
  send(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Body() dto: SendMessageDto,
  ): Promise<MessageDto> {
    if (dto.replyTo) this.replyToolsOnly();
    if (dto.asksForNumber && !this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true })) throw new NotFoundException();
    return this.messages.send(user, conversationId, dto);
  }

  /** The approved messages this customer can get, for when the 24 hours are over. */
  @UseGuards(ApprovedMessagesSwitch)
  @Get('approved')
  approvedFor(@CurrentUser() user: AuthenticatedUser, @Param('id') conversationId: string): Promise<ApprovedForChatDto> {
    return this.approved.forChat(user, conversationId);
  }

  /** Meta charges for this one. It goes out only if it is still what the person saw. */
  @UseGuards(ApprovedMessagesSwitch)
  @Post('approved')
  sendApproved(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Body() dto: SendApprovedDto,
  ): Promise<MessageDto> {
    return this.messages.sendApproved(user, conversationId, dto);
  }

  @Post('media')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 } }),
  )
  sendMedia(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @UploadedFile() file: SentFile | undefined,
    @Body() dto: SendMediaDto,
  ): Promise<MessageDto> {
    if (dto.replyTo) this.replyToolsOnly();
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

  /** Give a customer's message an emoji from this number, or take it back. */
  @Put(':messageId/reaction')
  react(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Param('messageId') messageId: string,
    @Body() dto: ReactDto,
  ): Promise<MessageDto> {
    this.replyToolsOnly();
    return this.reactions.react(user, conversationId, messageId, dto);
  }

  /** This answer was for one message only: the newer ones stay in "Needs reply". */
  @Post(':messageId/keep-waiting')
  keepWaiting(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') conversationId: string,
    @Param('messageId') messageId: string,
  ): Promise<ConversationDto> {
    return this.conversations.keepWaiting(user, conversationId, messageId);
  }

  private replyToolsOnly(): void {
    if (!this.config.get('REPLY_TOOLS_ENABLED', { infer: true })) throw new NotFoundException();
  }
}
