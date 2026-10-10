import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { WhatsAppProvider } from '@prisma/client';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class WhatsAppNumberDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: WhatsAppProvider }) provider!: WhatsAppProvider;
  @ApiProperty() phoneNumberId!: string;
  @ApiProperty() wabaId!: string;
  @ApiProperty() displayPhone!: string;
  @ApiProperty() displayName!: string;
  @ApiProperty() isActive!: boolean;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: [String] }) assignedUserIds!: string[];
}

export class CreateWhatsAppNumberDto {
  @ApiProperty() @IsString() @MinLength(1) phoneNumberId!: string;
  @ApiProperty() @IsString() @MinLength(1) wabaId!: string;
  @ApiProperty() @IsString() @MinLength(1) displayPhone!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(120) displayName!: string;
  @ApiProperty() @IsString() @MinLength(1) accessToken!: string;
}

export class UpdateWhatsAppNumberDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) displayName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() accessToken?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class AssignUsersDto {
  @ApiProperty({ type: [String] })
  @IsString({ each: true })
  userIds!: string[];
}

export class ThreeSixtyOnboardingUrlDto {
  @ApiProperty() url!: string;
}

export class ThreeSixtyConnectDto {
  @ApiProperty({ description: '360dialog channel id from the onboarding redirect' })
  @IsString()
  @MinLength(1)
  channelId!: string;
}

export class EmbeddedSignupDto {
  @ApiProperty({ description: 'Short-lived auth code from FB.login response' })
  @IsString()
  @MinLength(1)
  code!: string;

  @ApiProperty({ description: 'WABA id Meta returned in the signup message event' })
  @IsString()
  @MinLength(1)
  wabaId!: string;

  @ApiProperty({ description: 'Phone number id Meta returned in the signup message event' })
  @IsString()
  @MinLength(1)
  phoneNumberId!: string;
}
