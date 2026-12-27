import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { IsBoolean, IsEmail, IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AsSent } from 'src/common/as-sent.decorator';
import { Trim } from 'src/common/trim.decorator';

export class MemberDto {
  @ApiProperty() id!: string; // membership id
  @ApiProperty() userId!: string;
  @ApiProperty() email!: string;
  @ApiProperty() name!: string;
  @ApiPropertyOptional() avatarUrl?: string | null;
  @ApiProperty({ enum: Role }) role!: Role;
  @ApiProperty({ description: 'For an AGENT: may give their chats to a teammate' }) canHandOver!: boolean;
  @ApiProperty() createdAt!: Date;
}

export class MeDto extends MemberDto {
  @ApiProperty({ nullable: true, type: Date, description: 'Alerts only go to confirmed addresses' })
  emailConfirmedAt!: Date | null;
  @ApiProperty({ nullable: true, type: Date, description: 'When the newest link that still works was sent' })
  emailLinkSentAt!: Date | null;
}

export class ActivityDto {
  @ApiPropertyOptional({ example: 'Europe/London' }) @IsOptional() @IsString() @MaxLength(64) timeZone?: string;
}

export class InviteMemberDto {
  @ApiProperty()
  @Trim()
  @IsEmail({}, { message: 'Enter a full email address, such as name@example.com' })
  email!: string;

  @ApiProperty({ enum: Role, default: Role.AGENT })
  @IsEnum(Role)
  role!: Role;
}

export class UpdateMemberRoleDto {
  @ApiProperty({ enum: Role })
  @IsEnum(Role)
  role!: Role;
}

export class UpdateMemberPermissionsDto {
  @ApiProperty()
  @AsSent()
  @IsBoolean()
  canHandOver!: boolean;
}

export class InviteDto {
  @ApiProperty() id!: string;
  @ApiProperty() email!: string;
  @ApiProperty({ enum: Role }) role!: Role;
  @ApiProperty() status!: string;
  @ApiProperty() expiresAt!: Date;
  @ApiProperty() createdAt!: Date;
}

export class CreatedInviteDto extends InviteDto {
  @ApiProperty({ description: 'Single-use invite link token (shown only once)' })
  token!: string;

  @ApiProperty({ description: 'Full acceptance URL for the frontend' })
  acceptUrl!: string;
}

export class UpdateProfileDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) avatarUrl?: string;
}
