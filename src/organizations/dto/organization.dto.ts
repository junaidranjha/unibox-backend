import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class OrganizationDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() createdAt!: Date;
}

export class UpdateOrganizationDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(120) name!: string;
}
