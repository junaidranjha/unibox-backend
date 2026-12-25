import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiProperty, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { IsString, MaxLength } from 'class-validator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationDto, LabelDto } from 'src/conversations/dto/conversation.dto';
import { LabelsService } from './labels.service';

export class CreateLabelDto {
  @ApiProperty({ example: 'Delivery' }) @IsString() @MaxLength(40) name!: string;
}

@ApiTags('labels')
@Controller()
export class LabelsController {
  constructor(private readonly labels: LabelsService) {}

  @Get('labels')
  list(@CurrentUser() user: AuthenticatedUser): Promise<LabelDto[]> {
    return this.labels.list(user);
  }

  @Post('labels')
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateLabelDto): Promise<LabelDto> {
    return this.labels.create(user, dto.name);
  }

  /** Takes the label off every chat, so only for owners and admins. */
  @Delete('labels/:id')
  @Roles(Role.OWNER, Role.ADMIN)
  async remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    await this.labels.remove(user, id);
  }

  @Put('conversations/:id/labels/:labelId')
  attach(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('labelId') labelId: string,
  ): Promise<ConversationDto> {
    return this.labels.attach(user, id, labelId);
  }

  @Delete('conversations/:id/labels/:labelId')
  detach(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('labelId') labelId: string,
  ): Promise<ConversationDto> {
    return this.labels.detach(user, id, labelId);
  }
}
