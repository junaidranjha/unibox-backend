import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { QuietHours } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, Min,
  ValidateNested,
} from 'class-validator';
import type { QuietDay } from '../quiet-hours';
import { EMAIL_AFTER } from '../waiting-emails.service';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export class QuietDayDto implements QuietDay {
  @ApiProperty({ description: '0 is Sunday' }) @IsInt() @Min(0) @Max(6) day!: number;
  @ApiProperty() @IsBoolean() all!: boolean;
  @ApiProperty({ example: '08:00', description: 'For a whole day: when it ends on the next one' }) @Matches(TIME) until!: string;
  @ApiProperty({ example: '20:00' }) @Matches(TIME) from!: string;
  @ApiProperty({ example: '08:00', description: 'On the next day when it is before `from`' }) @Matches(TIME) to!: string;
}

export class NumberAlertDto {
  @ApiProperty() @IsString() whatsappNumberId!: string;
  // An open page of the version before does not send these two. Then they stay as they are.
  @ApiPropertyOptional() @IsOptional() @IsBoolean() sound?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() popup?: boolean;
  @ApiProperty({ description: 'Email this person when customers wait' }) @IsBoolean() email!: boolean;
  @ApiProperty({ enum: QuietHours, description: 'CLOSED: whenever the number is closed' }) @IsEnum(QuietHours) quiet!: QuietHours;
  @ApiProperty({ type: [QuietDayDto], description: 'Counts while `quiet` is DAYS' })
  @IsArray()
  @ArrayMaxSize(7)
  @ArrayUnique((d: QuietDayDto) => d?.day)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => QuietDayDto)
  quietDays!: QuietDayDto[];
}

export class AlertsDto {
  @ApiProperty({ enum: EMAIL_AFTER, description: 'Minutes' }) emailAfter!: number;
  @ApiProperty({ description: 'Pop-ups may show names and messages' }) popupText!: boolean;
  @ApiProperty({ type: [NumberAlertDto], description: 'Every number this person sees' }) numbers!: NumberAlertDto[];
}

export class UpdateAlertsDto {
  @ApiPropertyOptional({ enum: EMAIL_AFTER }) @IsOptional() @IsIn(EMAIL_AFTER) emailAfter?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() popupText?: boolean;
}

export class SaveNumberAlertsDto {
  @ApiProperty({ type: [NumberAlertDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @ArrayUnique((n: NumberAlertDto) => n?.whatsappNumberId)
  @IsObject({ each: true }) // a list inside the list would pass the next line
  @ValidateNested({ each: true })
  @Type(() => NumberAlertDto)
  numbers!: NumberAlertDto[];
}
