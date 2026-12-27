import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Put,
  UseGuards,
  type CanActivate,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ApprovedMessageDto, ApprovedMessagesDto, CreateApprovedMessageDto, SendApprovedMessageDto } from './approved-message.dto';
import { ApprovedMessagesService } from './approved-messages.service';
import { ApprovedSyncService } from './approved-sync.service';

/** While APPROVED_MESSAGES_ENABLED is off, none of this exists. */
@Injectable()
export class ApprovedMessagesSwitch implements CanActivate {
  constructor(private readonly sync: ApprovedSyncService) {}

  canActivate(): boolean {
    if (!this.sync.isOn) throw new NotFoundException();
    return true;
  }
}

@ApiTags('approved-messages')
@UseGuards(ApprovedMessagesSwitch)
@Controller('approved-messages')
export class ApprovedMessagesController {
  constructor(private readonly messages: ApprovedMessagesService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<ApprovedMessagesDto> {
    return this.messages.list(user);
  }

  @HttpCode(204)
  @Post('seen')
  seen(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    return this.messages.seen(user);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @Post()
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateApprovedMessageDto): Promise<ApprovedMessageDto> {
    return this.messages.create(user, dto);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @Put(':id')
  resend(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: SendApprovedMessageDto,
  ): Promise<ApprovedMessageDto> {
    return this.messages.resend(user, id, dto);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(200)
  @Post(':id/allow')
  allow(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ApprovedMessageDto> {
    return this.messages.allow(user, id);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(200)
  @Post(':id/stop')
  stop(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ApprovedMessageDto> {
    return this.messages.stop(user, id);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(200)
  @Post(':id/opened')
  opened(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<ApprovedMessageDto> {
    return this.messages.opened(user, id);
  }

  @Roles(Role.OWNER, Role.ADMIN)
  @Delete(':id')
  async remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    await this.messages.remove(user, id);
  }
}
