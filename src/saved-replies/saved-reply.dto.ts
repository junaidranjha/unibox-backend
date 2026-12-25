import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

export class SavedReplyDto {
  @ApiProperty() id!: string;
  @ApiProperty() title!: string;
  @ApiProperty() text!: string;
  @ApiProperty() canEdit!: boolean;
}

export class WriteSavedReplyDto {
  @ApiProperty({ example: 'Opening hours' }) @IsString() @MaxLength(80) title!: string;
  @ApiProperty() @IsString() @MaxLength(4096) text!: string;
}
