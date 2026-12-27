import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { FreeRepliesDto, HideFreeRepliesDto } from './dto/free-replies.dto';
import { FreeRepliesService } from './free-replies.service';

@ApiTags('whatsapp-numbers')
@Controller('whatsapp-numbers')
export class FreeRepliesController {
  constructor(private readonly free: FreeRepliesService) {}

  /** The free replies of the numbers you see, for everybody. */
  @Get('free-replies')
  list(@CurrentUser() user: AuthenticatedUser): Promise<FreeRepliesDto[]> {
    return this.free.list(user);
  }

  /** "Meta has my payment method": stop warning about this number and the others of its account. */
  @Post(':id/free-replies/paid')
  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(204)
  paid(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    return this.free.sayPaid(user.organizationId, id);
  }

  /** Ask the owners and admins to look at it, once an hour. */
  @Post(':id/free-replies/ask')
  @HttpCode(204)
  ask(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    return this.free.ask(user, id);
  }

  /** Close the notice above the inbox. Only for you. */
  @Post(':id/free-replies/hide')
  @HttpCode(204)
  hide(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() { state }: HideFreeRepliesDto): Promise<void> {
    return this.free.hide(user, id, state);
  }
}
