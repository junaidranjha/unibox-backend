import { Body, Controller, Delete, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { AssignmentsService } from './assignments.service';
import {
  AssignConversationDto,
  ConversationDto,
} from 'src/conversations/dto/conversation.dto';

@ApiTags('assignments')
@Controller('conversations/:id/assignment')
export class AssignmentsController {
  constructor(private readonly assignments: AssignmentsService) {}

  @Post()
  assign(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: AssignConversationDto,
  ): Promise<ConversationDto> {
    return this.assignments.assign(user, id, dto.userId);
  }

  @Delete()
  unassign(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<ConversationDto> {
    return this.assignments.unassign(user, id);
  }
}
