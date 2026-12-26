import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApprovedPurpose } from '@prisma/client';
import { IsBoolean, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from 'src/common/trim.decorator';
import { APPROVED_STATES, type ApprovedState } from './state';
import { LANGUAGES } from './text';

/** Who did something, and when. */
export class DoneByDto {
  @ApiProperty() at!: Date;
  @ApiProperty({ nullable: true, type: String, description: 'Null when their account was deleted' }) userId!: string | null;
  @ApiProperty({ nullable: true, type: String }) name!: string | null;
}

export class RefusalDto {
  @ApiProperty({ nullable: true, type: String, description: "Meta's word for why, such as SCAM" }) reason!: string | null;
  @ApiProperty({ nullable: true, type: String, description: "Meta's own sentences" }) advice!: string | null;
}

export class NewCheckDto {
  @ApiProperty({ nullable: true, type: Date, description: 'Null when Meta did not say when it becomes advertising' })
  until!: Date | null;
}

export class ApprovedMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'With blanks such as [First name]' }) text!: string;
  @ApiProperty({ enum: LANGUAGES }) language!: string;
  @ApiProperty({ description: 'An example for each blank, by its name' }) examples!: Record<string, string>;
  @ApiProperty({ enum: ApprovedPurpose, nullable: true }) purpose!: ApprovedPurpose | null;
  @ApiProperty({ enum: APPROVED_STATES }) state!: ApprovedState;
  @ApiProperty({ description: 'Meta charges more for it now' }) isAdvertising!: boolean;
  // The rest is only filled for owners and admins.
  @ApiProperty({ nullable: true, type: Date }) sentAt!: Date | null;
  @ApiProperty({ nullable: true, type: Date, description: 'When the announced change of its category happens' })
  changesAt!: Date | null;
  @ApiProperty({ nullable: true, type: Date }) pausedUntil!: Date | null;
  @ApiProperty({ description: 'Pauses that Meta counted: 0, 1 or 2' }) pauses!: number;
  @ApiProperty({ type: RefusalDto, nullable: true }) refusal!: RefusalDto | null;
  @ApiProperty({ type: DoneByDto, nullable: true, description: 'Who allowed it although it is advertising' })
  allowed!: DoneByDto | null;
  @ApiProperty({ type: NewCheckDto, nullable: true, description: 'Meta still takes a request to look again' })
  newCheck!: NewCheckDto | null;
  @ApiProperty({ type: DoneByDto, nullable: true, description: "Who opened Meta's page to ask for that" })
  opened!: DoneByDto | null;
}

/** The messages of one Meta account. All its numbers in this workspace share them. */
export class ApprovedAccountDto {
  @ApiProperty() wabaId!: string;
  @ApiProperty({ type: [ApprovedMessageDto] }) messages!: ApprovedMessageDto[];
  @ApiProperty({ nullable: true, type: Date, description: 'Set when Meta could not be asked for two days: since when' })
  unknownSince!: Date | null;
}

export class ApprovedMessagesDto {
  @ApiProperty({ type: [ApprovedAccountDto] }) accounts!: ApprovedAccountDto[];
  @ApiProperty({ type: [String], description: 'The names of owners and admins, who can change them' }) managers!: string[];
}

class ApprovedTextDto {
  @ApiProperty() @Trim() @IsString() @IsNotEmpty({ message: 'Give it a name.' }) @MaxLength(80) name!: string;
  @ApiProperty() @Trim() @IsString() @MaxLength(4096) text!: string;
  @ApiProperty({ enum: LANGUAGES }) @IsIn(LANGUAGES) language!: string;
  @ApiProperty() @IsObject() examples!: Record<string, unknown>;
  @ApiPropertyOptional({ description: 'The person saw that this one is sent as advertising. Needed for FIRST_MESSAGE' })
  @IsOptional()
  @IsBoolean()
  asAdvertising?: boolean;
}

export class SendApprovedMessageDto extends ApprovedTextDto {}

export class CreateApprovedMessageDto extends ApprovedTextDto {
  @ApiProperty() @IsString() @MaxLength(64) wabaId!: string;
  @ApiPropertyOptional({
    enum: ApprovedPurpose, nullable: true,
    description: "What a copy of a prepared message is for. ASK_NUMBER adds WhatsApp's button; FIRST_MESSAGE is advertising",
  })
  @IsOptional()
  @IsIn(Object.values(ApprovedPurpose))
  purpose?: ApprovedPurpose | null;
}

/** With the socket event approved.updated, for owners and admins: what became of one message. */
export interface ApprovedNewsDto {
  id: string;
  name: string;
  was: ApprovedState;
  state: ApprovedState;
  isAdvertising: boolean;
}
