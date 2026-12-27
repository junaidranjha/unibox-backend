import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsObject, IsString, Matches, Max, MaxLength, Min, ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AsSent } from 'src/common/as-sent.decorator';
import { Trim } from 'src/common/trim.decorator';
import type { DaysOff, OpenDay } from '../working-hours';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const hasBreak = (d: OpenDay): boolean => d.from2 !== null || d.to2 !== null;

export class OpenDayDto implements OpenDay {
  @ApiProperty({ description: '0 is Sunday' }) @IsInt() @Min(0) @Max(6) day!: number;
  @ApiProperty() @IsBoolean() open!: boolean;
  @ApiProperty({ example: '09:00' }) @Matches(TIME) from!: string;
  @ApiProperty({ example: '18:00', description: 'On the next day when it is not after `from`' }) @Matches(TIME) to!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Open again after a break' }) @ValidateIf(hasBreak) @Matches(TIME) from2!: string | null;
  @ApiProperty({ type: String, nullable: true }) @ValidateIf(hasBreak) @Matches(TIME) to2!: string | null;
}

export class DaysOffDto implements DaysOff {
  @ApiProperty() @Trim() @IsString() @MaxLength(60) name!: string;
  @ApiProperty({ example: '2026-12-25' }) @Matches(DAY) from!: string;
  @ApiProperty({ example: '2026-12-26', description: 'The last day, or the same as `from`' }) @Matches(DAY) to!: string;
}

export class AutoMessageDto {
  @ApiProperty() @AsSent() @IsBoolean() isOn!: boolean;
  @ApiProperty() @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\0/g, '').trim() : value)) @IsString() @MaxLength(1000) text!: string;
}

export class NumberHoursDto {
  @ApiProperty({ description: 'Off: the number counts as always open' }) @AsSent() @IsBoolean() isOn!: boolean;
  @ApiProperty({ example: 'Europe/London' }) @IsString() @MaxLength(64) timeZone!: string;
  @ApiProperty({ type: [OpenDayDto], description: 'All seven days' })
  @IsArray()
  @ArrayMinSize(7)
  @ArrayMaxSize(7)
  @ArrayUnique((d: OpenDayDto) => d?.day)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => OpenDayDto)
  week!: OpenDayDto[];
  @ApiProperty({ type: [DaysOffDto] })
  @IsArray()
  @ArrayMaxSize(100)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => DaysOffDto)
  daysOff!: DaysOffDto[];
  @ApiProperty() @IsObject() @ValidateNested() @Type(() => AutoMessageDto) welcome!: AutoMessageDto;
  @ApiProperty({ description: '[opening time] in it becomes the time' }) @IsObject() @ValidateNested() @Type(() => AutoMessageDto) away!: AutoMessageDto;
  @ApiProperty({ description: 'The one you changed. 0: there were no hours yet' }) @IsInt() @Min(0) @Max(2_147_483_647) version!: number;
}
