import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ImportState, MetaLink, NumberColor, UnlinkReason, WhatsAppProvider } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  Equals,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { AsSent } from 'src/common/as-sent.decorator';
import { Trim } from 'src/common/trim.decorator';
import { NumberHoursDto } from 'src/number-hours/dto/number-hours.dto';

/** For a number that is also used in the WhatsApp Business app on a phone. */
export class PhoneAppDto {
  @ApiProperty({ enum: UnlinkReason, nullable: true, description: 'Why it is no longer linked' })
  unlinkReason!: UnlinkReason | null;
  @ApiProperty({ enum: ImportState, description: 'How far copying the older chats is' })
  historyState!: ImportState;
  @ApiProperty({ description: 'Of the older chats, 0 to 100, as Meta reports it' }) progress!: number;
  @ApiProperty({ description: 'Older messages stored' }) messages!: number;
  @ApiProperty({ description: 'Older messages left out, because Meta hides the phone number' })
  skippedMessages!: number;
  @ApiProperty({ nullable: true, type: Date, description: 'When copying the older chats ended, in whatever way' })
  finishedAt!: Date | null;
  @ApiProperty({ enum: ImportState }) namesState!: ImportState;
  @ApiProperty({ description: "Names from the phone's contact list" }) names!: number;
}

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
  @ApiProperty({
    enum: MetaLink,
    nullable: true,
    description:
      'How Meta sends us the messages of a number added with Meta details. isConnected is true only for RECEIVING, and for null while it was not checked yet. Null for all other numbers.',
  })
  metaLink!: MetaLink | null;
  @ApiProperty({ type: PhoneAppDto, nullable: true }) phoneApp!: PhoneAppDto | null;
  @ApiProperty({ nullable: true, type: Date, description: 'When the newest live message of a customer was sent' })
  lastInboundAt!: Date | null;
  @ApiProperty({ type: NumberHoursDto, nullable: true, description: 'Null: never set, so always open' }) hours!: NumberHoursDto | null;
  @ApiProperty({ description: 'Somebody accepted that WhatsApp may block it. Only matters for a number linked with a QR code' })
  qrRiskAccepted!: boolean;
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
  @ApiPropertyOptional() @AsSent() @IsOptional() @IsBoolean() isActive?: boolean;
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

  @ApiProperty({ enum: [true], description: 'The person read that WhatsApp may block the number, and accepts it' })
  @AsSent()
  @Equals(true, { message: 'First accept that WhatsApp may block this number' })
  acceptsRisk!: true;
}

export class ReconnectDto {
  @ApiPropertyOptional({ description: 'For a number linked with a QR code, once: see qrRiskAccepted' })
  @AsSent()
  @IsOptional()
  @IsBoolean()
  acceptsRisk?: boolean;
}

/** What can be in the way when a number with typed-in Meta details is connected. A part of MetaLink. */
export const META_PROBLEMS = ['TOKEN_REFUSED', 'META_REFUSED', 'OTHER_APP', 'UNCONFIRMED'] as const;
export type MetaProblem = (typeof META_PROBLEMS)[number];

/** Current link state of an UNOFFICIAL number, polled by the connect UI. */
export class ConnectionStatusDto {
  @ApiProperty({ description: 'Gateway session status', example: 'qr_ready' })
  status!: string;

  @ApiProperty({ description: 'True once the session reached ready and the number is active.' })
  connected!: boolean;

  @ApiPropertyOptional({
    description:
      'WRONG_PHONE: a phone other than this number was linked, so it was not accepted. The others are for a number with typed-in Meta details. TOKEN_REFUSED: Meta does not accept the access token. META_REFUSED: Meta did not let us receive its messages. OTHER_APP: the token was made for another Meta app, which gets them instead. UNCONFIRMED: only a first message can show that it works.',
    enum: ['WRONG_PHONE', ...META_PROBLEMS],
  })
  problem?: 'WRONG_PHONE' | MetaProblem;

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

/** Connect a number that stays in the WhatsApp Business app. The ids only say where to look. */
export class PhoneAppConnectDto {
  @ApiProperty({ description: 'Short-lived auth code from FB.login response' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  code!: string;

  @ApiProperty({ description: 'WhatsApp Business account id from the signup message event' })
  @MetaId()
  wabaId!: string;

  @ApiPropertyOptional({ description: 'Phone number id, which only newer signup versions return' })
  @IsOptional()
  @MetaId()
  phoneNumberId?: string;
}
