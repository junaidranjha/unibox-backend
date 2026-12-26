import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from 'src/common/trim.decorator';

export class OrganizationDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() createdAt!: Date;
}

export class UpdateOrganizationDto {
  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1, { message: 'Enter a workspace name' })
  @MaxLength(120, { message: 'The workspace name can have 120 characters at most' })
  name!: string;
}
