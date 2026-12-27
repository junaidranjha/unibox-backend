import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApprovedPurpose, ApprovedWarning } from '@prisma/client';
import { IsBoolean, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CLIENT_ID } from 'src/conversations/dto/conversation.dto';
import { AsSent } from 'src/common/as-sent.decorator';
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

export class WarningDto {
  @ApiProperty({ enum: ApprovedWarning }) kind!: ApprovedWarning;
  @ApiProperty() at!: Date;
  @ApiProperty({ nullable: true, type: Date, description: 'Null when Meta did not say how long' }) until!: Date | null;
}

export class DailyLimitDto {
  @ApiProperty({ description: 'People that all numbers of the Meta business may write to first in 24 hours' }) perDay!: number;
  @ApiProperty({ description: 'At least so many in the last 24 hours: Meta also counts what other programs sent' }) used!: number;
}

/** The messages of one Meta account. All its numbers in this workspace share them. */
export class ApprovedAccountDto {
  @ApiProperty() wabaId!: string;
  @ApiProperty({ type: [ApprovedMessageDto] }) messages!: ApprovedMessageDto[];
  @ApiProperty({ nullable: true, type: Date, description: 'Set when Meta could not be asked for two days: since when' })
  unknownSince!: Date | null;
  // Only for owners and admins.
  @ApiProperty({ type: WarningDto, nullable: true, description: 'Meta says that messages were sent as the wrong, cheaper kind' })
  warning!: WarningDto | null;
  @ApiProperty({ type: DailyLimitDto, nullable: true, description: 'Null when there is none, or Meta did not say' })
  limit!: DailyLimitDto | null;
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
  @AsSent()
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

/** One that can be sent to a customer. */
export class UsableMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'With blanks such as [First name]' }) text!: string;
  @ApiProperty({ description: 'An example for each blank, by its name' }) examples!: Record<string, string>;
  @ApiProperty({ enum: ApprovedPurpose, nullable: true }) purpose!: ApprovedPurpose | null;
  @ApiProperty({ description: 'Meta charges more for it' }) isAdvertising!: boolean;
  @ApiProperty({ description: 'It becomes advertising soon' }) turns!: boolean;
  @ApiProperty({ nullable: true, type: Date, description: 'When it does, or when Meta stops taking it' }) changesAt!: Date | null;
  @ApiProperty({
    enum: ['US', 'TOO_SOON'], nullable: true,
    description: 'Why this customer cannot get it: no advertising in the United States, or WhatsApp held some back in the last 24 hours',
  })
  block!: 'US' | 'TOO_SOON' | null;
}

/** What can be sent in one chat once the 24 hours are over. */
export class ApprovedForChatDto {
  @ApiProperty({ type: [UsableMessageDto] }) messages!: UsableMessageDto[];
  @ApiProperty({ type: [String], description: 'The names of those that WhatsApp is reading' }) waiting!: string[];
  @ApiProperty({ description: 'How many count as advertising and wait for an owner or admin to allow that' }) undecided!: number;
  @ApiProperty({ description: 'The account of this number has messages, ready or not' }) hasAny!: boolean;
  @ApiProperty({ description: 'The business wrote to as many people as WhatsApp allows in 24 hours. Meta may still count more than we do' })
  limitReached!: boolean;
  @ApiProperty({ description: 'This person was told what approved messages are' }) isKnown!: boolean;
  @ApiProperty({ nullable: true, type: Date, description: 'An approved message of the last 24 hours that the customer has not answered' })
  sentAt!: Date | null;
  @ApiProperty({ nullable: true, type: String, description: 'The newest approved message that waits for an answer, to be named when the next one is sent' })
  sentId!: string | null;
  @ApiProperty({ description: 'The customer never wrote in this chat, and nobody has said for this number that they agreed to be written to. The next one goes out only with `agreed`' })
  needsPermission!: boolean;
}

export class SendApprovedDto {
  @ApiProperty() @IsString() @MaxLength(64) approvedMessageId!: string;
  @ApiProperty({ description: 'What stands in each blank, by its name' }) @IsObject() values!: Record<string, unknown>;
  @ApiProperty({ description: 'What the person saw that the customer will get' }) @IsString() @MaxLength(8192) text!: string;
  @ApiProperty({ description: 'The person was told that Meta charges it as advertising' }) @AsSent() @IsBoolean() isAdvertising!: boolean;
  @ApiProperty({ description: 'Made up by the client; a repeat with the same id is not sent twice' }) @Matches(CLIENT_ID) clientId!: string;
  @ApiPropertyOptional({
    nullable: true, type: String,
    description: 'The sentId that the person saw. When another one went out since, this one does not, so that no customer gets two by accident',
  })
  @IsOptional() @IsString() @MaxLength(64) afterId?: string | null;
  @ApiPropertyOptional({ description: 'The person said that this customer agreed to get WhatsApp messages. Needed with needsPermission, and stored then with their name' })
  @AsSent() @IsOptional() @IsBoolean() agreed?: boolean;
}

/** With the socket event approved.updated, for owners and admins: what became of one message. */
export interface ApprovedNewsDto {
  id: string;
  name: string;
  was: ApprovedState;
  state: ApprovedState;
  isAdvertising: boolean;
}
