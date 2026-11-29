import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  WhatsAppHistoryBackfillStatus,
  WhatsAppProvider,
  WhatsAppSessionStatus,
} from '@prisma/client';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class WhatsAppNumberDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: WhatsAppProvider }) provider!: WhatsAppProvider;
  @ApiProperty() phoneNumberId!: string;
  @ApiProperty({ nullable: true, type: String }) wabaId!: string | null;
  @ApiProperty() displayPhone!: string;
  @ApiProperty() displayName!: string;

  /** DEPRECATED: derived from `sessionStatus === READY`. Kept for one release — consume `sessionStatus`. */
  @ApiProperty() isActive!: boolean;

  @ApiProperty({ enum: WhatsAppSessionStatus })
  sessionStatus!: WhatsAppSessionStatus;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'Verbatim provider detail for RESTRICTED (e.g. "reachout_timelock:A-001").' })
  sessionStatusDetail!: string | null;

  @ApiPropertyOptional({ enum: WhatsAppHistoryBackfillStatus })
  historyBackfillStatus!: WhatsAppHistoryBackfillStatus;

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

/** Connect an UNOFFICIAL (OpenWA gateway) number. No Meta phone_number_id / WABA / token: the number
 *  is linked by scanning a QR (or entering a pairing code) in WhatsApp → Linked Devices. */
export class UnofficialConnectDto {
  @ApiProperty({ example: 'Personal' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  displayName!: string;

  @ApiProperty({ description: 'Phone in E.164, e.g. +14155551234', example: '+14155551234' })
  @IsString()
  @MinLength(1)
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
  @IsString()
  @MinLength(1)
  wabaId!: string;

  @ApiProperty({ description: 'Phone number id Meta returned in the signup message event' })
  @IsString()
  @MinLength(1)
  phoneNumberId!: string;
}

/** Chapter 9: progress view of a number's historical backfill. Polled by the UI and also pushed
 *  via the `whatsappNumber.historyProgress` socket event. */
export class HistoryStatusDto {
  @ApiProperty() numberId!: string;

  @ApiProperty({ enum: WhatsAppHistoryBackfillStatus })
  status!: WhatsAppHistoryBackfillStatus;

  @ApiPropertyOptional({ nullable: true, type: Number, description: 'Null until the first chat page has been fetched.' })
  chatsTotal!: number | null;

  @ApiProperty() chatsDone!: number;
  @ApiProperty() messagesImported!: number;

  @ApiPropertyOptional({ nullable: true, type: Date })
  startedAt!: Date | null;

  @ApiPropertyOptional({ nullable: true, type: Date })
  completedAt!: Date | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  error!: string | null;

  @ApiProperty({ description: 'A cancel was requested; the worker exits at the next chat boundary.' })
  cancelRequested!: boolean;
}
