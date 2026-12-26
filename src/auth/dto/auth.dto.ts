import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from 'src/common/trim.decorator';

export class SignupDto {
  @ApiProperty({ example: 'owner@example.com' })
  @Trim()
  @IsEmail({}, { message: 'Enter a full email address, such as name@example.com' })
  email!: string;

  @ApiProperty({ example: 'Str0ngPass!', minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @ApiProperty({ example: 'Jane Doe' })
  @Trim()
  @IsString()
  @MinLength(1, { message: 'Enter your name' })
  @MaxLength(120, { message: 'The name can have 120 characters at most' })
  name!: string;

  @ApiPropertyOptional({ example: 'Acme Inc' })
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(1, { message: 'Enter a workspace name' })
  @MaxLength(120, { message: 'The workspace name can have 120 characters at most' })
  organizationName?: string;
}

export class LoginDto {
  @ApiProperty()
  @Trim()
  @IsEmail({}, { message: 'Enter a full email address, such as name@example.com' })
  email!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class ForgotPasswordDto {
  @ApiProperty()
  @Trim()
  @IsEmail({}, { message: 'Enter a full email address, such as name@example.com' })
  email!: string;
}

export class ResetTokenDto {
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  token!: string;
}

export class ResetPasswordDto extends ResetTokenDto {
  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;
}

export class EmailTokenDto extends ResetTokenDto {}

export class ConfirmedEmailDto {
  @ApiProperty() email!: string;
}

export class EmailPreviewDto extends ConfirmedEmailDto {
  @ApiProperty() isConfirmed!: boolean;
}

export class ResetPreviewDto {
  @ApiProperty() email!: string;
}

/** The password again, before something that cannot be undone. */
export class ConfirmPasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1, { message: 'Enter your password' })
  @MaxLength(128)
  password!: string;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  refreshToken!: string;
}

export class AcceptInviteDto {
  @ApiProperty()
  @IsString()
  token!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1, { message: 'Enter your name' })
  @MaxLength(120, { message: 'The name can have 120 characters at most' })
  name!: string;
}

export class InviteTokenDto {
  @ApiProperty()
  @IsString()
  token!: string;
}

export class InvitePreviewDto {
  @ApiProperty() email!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty() invitedByName!: string;
  @ApiProperty({ description: 'The person already has an account and joins with its password.' })
  hasAccount!: boolean;
}

export class AuthTokensDto {
  @ApiProperty() accessToken!: string;
  @ApiProperty() refreshToken!: string;
}

export class SessionUserDto {
  @ApiProperty() id!: string;
  @ApiProperty() email!: string;
  @ApiProperty() name!: string;
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ enum: ['OWNER', 'ADMIN', 'AGENT'] }) role!: 'OWNER' | 'ADMIN' | 'AGENT';
  @ApiProperty({ description: 'For an AGENT: may give their chats to a teammate' }) canHandOver!: boolean;
}

export class AuthResponseDto {
  @ApiProperty({ type: AuthTokensDto }) tokens!: AuthTokensDto;
  @ApiProperty({ type: SessionUserDto }) user!: SessionUserDto;
}
