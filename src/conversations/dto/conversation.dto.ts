import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ConversationStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { PaginationQueryDto } from 'src/common/dto/pagination.dto';

export class ConversationContactDto {
  @ApiProperty() id!: string;
  @ApiProperty() waId!: string;
  @ApiPropertyOptional() name?: string | null;
  @ApiPropertyOptional() profileName?: string | null;
}

export class ConversationAssignmentDto {
  @ApiProperty() userId!: string;
  @ApiProperty() userName!: string;
  @ApiProperty() assignedAt!: Date;
}

export class ConversationDto {
  @ApiProperty() id!: string;
  @ApiProperty() whatsappNumberId!: string;
  @ApiProperty({ enum: ConversationStatus }) status!: ConversationStatus;
  @ApiPropertyOptional() lastMessageAt?: Date | null;
  @ApiPropertyOptional() lastMessagePreview?: string | null;
  @ApiProperty() unreadCount!: number;
  @ApiProperty({ type: ConversationContactDto }) contact!: ConversationContactDto;
  @ApiPropertyOptional({ type: ConversationAssignmentDto })
  assignment?: ConversationAssignmentDto | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}

export class ListConversationsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() whatsappNumberId?: string;
  @ApiPropertyOptional({ enum: ConversationStatus })
  @IsOptional()
  @IsEnum(ConversationStatus)
  status?: ConversationStatus;

  @ApiPropertyOptional({ description: 'mine | unassigned | all', default: 'all' })
  @IsOptional()
  @IsString()
  scope?: 'mine' | 'unassigned' | 'all';
}

export class MessageDto {
  @ApiProperty() id!: string;
  @ApiProperty() conversationId!: string;
  @ApiProperty({ enum: ['INBOUND', 'OUTBOUND'] }) direction!: 'INBOUND' | 'OUTBOUND';
  @ApiProperty() type!: string;
  @ApiPropertyOptional() text?: string | null;
  @ApiPropertyOptional({ description: 'What to show when there is no text, e.g. "Missed voice call"' })
  label?: string | null;
  @ApiPropertyOptional() mediaUrl?: string | null;
  @ApiProperty() status!: string;
  @ApiPropertyOptional() errorMessage?: string | null;
  @ApiPropertyOptional() sentByUserId?: string | null;
  @ApiProperty() createdAt!: Date;
}

export class ListMessagesQueryDto {
  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 50;

  @ApiPropertyOptional({ description: 'Return messages older than this message id' })
  @IsOptional()
  @IsString()
  before?: string;
}

export class SendMessageDto {
  @ApiProperty({ example: 'Hello 👋' })
  @IsString()
  text!: string;
}

export class AssignConversationDto {
  @ApiPropertyOptional({ description: 'User id to assign; omit for round-robin auto-assign' })
  @IsOptional()
  @IsString()
  userId?: string;
}
