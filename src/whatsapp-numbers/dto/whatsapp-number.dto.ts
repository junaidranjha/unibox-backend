import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { NumberColor, WhatsAppProvider } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Trim } from 'src/common/trim.decorator';

export class WhatsAppNumberDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: WhatsAppProvider }) provider!: WhatsAppProvider;
  @ApiProperty() phoneNumberId!: string;
  @ApiProperty({ nullable: true, type: String }) wabaId!: string | null;
  @ApiProperty() displayPhone!: string;
  @ApiProperty() displayName!: string;
  @ApiProperty({ enum: NumberColor }) color!: NumberColor;
  @ApiProperty({ description: 'Switched on by an admin' }) isActive!: boolean;
  @ApiProperty({ description: 'Linked to WhatsApp. Sending needs isActive and isConnected' })
  isConnected!: boolean;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: [String] }) assignedUserIds!: string[];
}

/**
 * A phone number with its country code, stored as "+" and digits. Without the code it can never
 * match the phone that WhatsApp reports, so the number could not be connected.
 */
const InternationalPhone = (): PropertyDecorator =>
  applyDecorators(
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string'
        ? value.replace(/[\s().-]/g, '').replace(/^(00|\+)?(?=\d)/, '+')
        : value,
    ),
    Matches(/^\+[1-9]\d{7,14}$/, {
      message: 'Enter the phone number with its country code, such as +92 300 1234567',
    }),
  );

/** An ID from Meta. Digits only, because it becomes part of a web address. */
const MetaId = (): PropertyDecorator =>
  applyDecorators(Trim(), Matches(/^\d{1,30}$/, { message: '$property must be a number, without spaces' }));

export class CreateWhatsAppNumberDto {
  @ApiProperty() @MetaId() phoneNumberId!: string;
  @ApiProperty() @MetaId() wabaId!: string;
  @ApiProperty() @InternationalPhone() displayPhone!: string;
  @ApiProperty() @Trim() @IsString() @MinLength(1) @MaxLength(120) displayName!: string;
  @ApiProperty() @Trim() @IsString() @MinLength(1) accessToken!: string;
}

export class UpdateWhatsAppNumberDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(120) displayName?: string;
  @ApiPropertyOptional({ enum: NumberColor }) @IsOptional() @IsEnum(NumberColor) color?: NumberColor;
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
  @Matches(/^\w{1,64}$/, { message: 'This is not a 360dialog channel' })
  channelId!: string;
}

/** Connect an UNOFFICIAL (OpenWA gateway) number. No Meta phone_number_id / WABA / token: the number
 *  is linked by scanning a QR (or entering a pairing code) in WhatsApp → Linked Devices. */
export class UnofficialConnectDto {
  @ApiProperty({ example: 'Personal' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  displayName!: string;

  @ApiProperty({ description: 'Phone in E.164, e.g. +14155551234', example: '+14155551234' })
  @InternationalPhone()
  displayPhone!: string;

  @ApiPropertyOptional({
    description: 'Gateway engine pool this number is homed to. Omit for the provider default (Baileys).',
    enum: ['BAILEYS', 'WWEBJS'],
  })
  @IsOptional()
  @IsIn(['BAILEYS', 'WWEBJS'])
  engine?: 'BAILEYS' | 'WWEBJS';
}

/** Current link state of an UNOFFICIAL number, polled by the connect UI. */
export class ConnectionStatusDto {
  @ApiProperty({ description: 'Gateway session status', example: 'qr_ready' })
  status!: string;

  @ApiProperty({ description: 'True once the session reached ready and the number is active.' })
  connected!: boolean;

  @ApiPropertyOptional({
    description: 'WRONG_PHONE: a phone other than this number was linked, so it was not accepted.',
    enum: ['WRONG_PHONE'],
  })
  problem?: 'WRONG_PHONE';

  @ApiPropertyOptional({
    description: 'QR payload to render (present while status is qr_ready). Render as a QR image on the client.',
    nullable: true,
    type: String,
  })
  qrCode?: string | null;
}

export class UnofficialPairingCodeRequestDto {
  @ApiProperty({
    description: 'Recipient phone in international format, digits only (country code + number).',
    example: '14155551234',
  })
  @IsString()
  @Matches(/^[1-9]\d{6,14}$/, { message: 'phoneNumber must be digits only in international format' })
  phoneNumber!: string;
}

export class UnofficialPairingCodeResponseDto {
  @ApiProperty({ example: 'ABCD1234' })
  pairingCode!: string;

  @ApiProperty({ example: 'qr_ready' })
  status!: string;
}

export class EmbeddedSignupDto {
  @ApiProperty({ description: 'Short-lived auth code from FB.login response' })
  @IsString()
  @MinLength(1)
  code!: string;

  @ApiProperty({ description: 'WABA id Meta returned in the signup message event' })
  @MetaId()
  wabaId!: string;

  @ApiProperty({ description: 'Phone number id Meta returned in the signup message event' })
  @MetaId()
  phoneNumberId!: string;
}
