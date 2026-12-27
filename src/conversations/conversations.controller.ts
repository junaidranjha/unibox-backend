import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { PaginatedResult } from 'src/common/dto/pagination.dto';
import { ConversationsService } from './conversations.service';
import { NotesService } from './notes.service';
import {
  ChatEventDto,
  ChatGapDto,
  ConversationCountsDto,
  ConversationDto,
  CreateNoteDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  MentionableDto,
  MessageDto,
  NoteDto,
  UpdateStatusDto,
  UpdateUnreadDto,
} from './dto/conversation.dto';

@ApiTags('conversations')
@Controller('conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly notes: NotesService,
  ) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListConversationsQueryDto,
  ): Promise<PaginatedResult<ConversationDto>> {
    return this.conversations.list(user, query);
  }

  /** Unread chats per number, chats waiting for a reply and your unseen mentions. */
  @Get('counts')
  counts(@CurrentUser() user: AuthenticatedUser): Promise<ConversationCountsDto> {
    return this.conversations.counts(user);
  }

  @Get(':id')
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<ConversationDto> {
    return this.conversations.get(user, id);
  }

  /** The same customer's chats on your other numbers. */
  @Get(':id/related')
  related(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<ConversationDto[]> {
    return this.conversations.related(user, id);
  }

  /** Times in which the number of this chat did not work, so messages may be missing. */
  @Get(':id/gaps')
  gaps(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ChatGapDto[]> {
    return this.conversations.gaps(user, id);
  }

  /** What happened to this chat besides messages, such as a customer's new phone number. */
  @Get(':id/events')
  events(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ChatEventDto[]> {
    return this.conversations.events(user, id);
  }

  @Get(':id/notes')
  listNotes(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<NoteDto[]> {
    return this.notes.list(user, id);
  }

  /** Internal: a note never leaves ingeniousTrio. */
  @Post(':id/notes')
  createNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CreateNoteDto,
  ): Promise<NoteDto> {
    return this.notes.create(user, id, dto);
  }

  /** Teammates who can see this chat, for @mentions. */
  @Get(':id/mentionable')
  mentionable(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<MentionableDto[]> {
    return this.notes.mentionable(user, id);
  }

  @Get(':id/messages')
  listMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() query: ListMessagesQueryDto,
  ): Promise<MessageDto[]> {
    return this.conversations.listMessages(user, id, query);
  }

  @Post(':id/read')
  async markRead(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<void> {
    await this.conversations.markRead(user, id);
  }

  /** From the menu of a chat, without opening it. */
  @Put(':id/unread')
  updateUnread(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateUnreadDto,
  ): Promise<ConversationDto> {
    return this.conversations.updateUnread(user, id, dto);
  }

  @Patch(':id/status')
  updateStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateStatusDto,
  ): Promise<ConversationDto> {
    return this.conversations.updateStatus(user, id, dto.status);
  }
}
