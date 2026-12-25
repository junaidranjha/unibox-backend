import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { SavedReplyDto, WriteSavedReplyDto } from './saved-reply.dto';
import { SavedRepliesService } from './saved-replies.service';

@ApiTags('saved-replies')
@Controller('saved-replies')
export class SavedRepliesController {
  constructor(private readonly replies: SavedRepliesService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<SavedReplyDto[]> {
    return this.replies.list(user);
  }

  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: WriteSavedReplyDto,
  ): Promise<SavedReplyDto> {
    return this.replies.create(user, dto);
  }

  @Put(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: WriteSavedReplyDto,
  ): Promise<SavedReplyDto> {
    return this.replies.update(user, id, dto);
  }

  @Delete(':id')
  async remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    await this.replies.remove(user, id);
  }
}
