import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { LookUpDto, NewChatDto, NewChatOptionsDto, PermissionDto, PersonDto, StartChatDto, StartedChatDto } from './new-chat.dto';
import { NewChatsService } from './new-chats.service';

@ApiTags('new chats')
@Controller('new-chats')
export class NewChatsController {
  constructor(private readonly newChats: NewChatsService) {}

  /** Up to five customers of this name or number, from the chats that this person can see. */
  @Get('people')
  people(@CurrentUser() user: AuthenticatedUser, @Query('q') q?: string): Promise<PersonDto[]> {
    return this.newChats.people(user, typeof q === 'string' ? q.slice(0, 100) : '');
  }

  /** What can be sent to somebody new, from each number. */
  @Get('options')
  options(@CurrentUser() user: AuthenticatedUser): Promise<NewChatOptionsDto> {
    return this.newChats.options(user);
  }

  /** Whether there is a chat with this person already. Not a GET: a phone number does not belong in an address. */
  @Post('look-up')
  @HttpCode(200)
  lookUp(@CurrentUser() user: AuthenticatedUser, @Body() dto: NewChatDto): Promise<LookUpDto> {
    return this.newChats.lookUp(user, dto);
  }

  /** Opens the chat and sends its first message. */
  @Post()
  start(@CurrentUser() user: AuthenticatedUser, @Body() dto: StartChatDto): Promise<StartedChatDto> {
    return this.newChats.start(user, dto);
  }

  /** Who said that this customer agreed to be written to, for each number. `permission` is the first of them, null when they wrote first. */
  @Get('permission/:conversationId')
  async permission(@CurrentUser() user: AuthenticatedUser, @Param('conversationId') id: string): Promise<{ permission: PermissionDto | null; permissions: PermissionDto[] }> {
    const permissions = await this.newChats.permissions(user, id);
    return { permission: permissions[0] ?? null, permissions };
  }
}
