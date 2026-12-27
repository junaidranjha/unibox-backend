import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsOptional, IsString } from 'class-validator';

export class SetReminderDto {
  @ApiProperty({ description: 'When the chat comes back' }) @Type(() => Date) @IsDate() at!: Date;

  @ApiPropertyOptional({
    description: 'For owners and admins: put back the reminder of whoever has the chat, after removing it by mistake',
  })
  @IsOptional()
  @IsString()
  userId?: string;
}
