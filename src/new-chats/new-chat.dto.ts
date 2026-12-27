import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApprovedPurpose } from '@prisma/client';
import { Equals, IsBoolean, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { APPROVED_STATES, type ApprovedState } from 'src/approved-messages/state';
import { AsSent } from 'src/common/as-sent.decorator';
import { Trim } from 'src/common/trim.decorator';
import { CLIENT_ID, ConversationContactDto, MessageDto } from 'src/conversations/dto/conversation.dto';

/** With the country code. What people type at home is made complete on the page, which asks for the country. */
const PHONE = /^\+[1-9][\d ().-]{5,24}$/;

/** Who to write to, and from which number of ours. */
export class NewChatDto {
  @ApiProperty() @IsString() @MaxLength(64) whatsappNumberId!: string;

  @ApiPropertyOptional({ example: '+44 7700 900123', description: 'With the country code. Not with contactId' })
  @ValidateIf((dto: NewChatDto) => !dto.contactId)
  @IsString()
  @Matches(PHONE, { message: 'Enter a complete phone number, with its country code.' })
  phone?: string;

  @ApiPropertyOptional({ description: 'Somebody who has a chat that this person can see' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  contactId?: string;

  @ApiPropertyOptional({ description: 'With contactId: one of their chats. It leads to them when two chats were joined meanwhile and the contact is gone' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  chatId?: string;
}

export class StartChatDto extends NewChatDto {
  @ApiPropertyOptional({ description: 'What to call somebody who is new' })
  @Trim()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiProperty({ description: 'The person said that this customer agreed to get WhatsApp messages. Without it nothing is sent' })
  @AsSent()
  @Equals(true, { message: 'Nothing was sent. Say first that they agreed to get WhatsApp messages from you.' })
  agreed!: boolean;

  @ApiPropertyOptional({ description: 'Needed on official numbers' }) @IsOptional() @IsString() @MaxLength(64) approvedMessageId?: string;

  @ApiPropertyOptional({ description: 'What stands in each blank, by its name. With approvedMessageId' })
  @ValidateIf((dto: StartChatDto) => !!dto.approvedMessageId)
  @IsObject()
  values?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'The person was told that Meta charges it as advertising. With approvedMessageId' })
  @AsSent()
  @ValidateIf((dto: StartChatDto) => !!dto.approvedMessageId)
  @IsBoolean()
  isAdvertising?: boolean;

  @ApiProperty({ description: 'What the person saw that the customer will get' }) @IsString() @MaxLength(8192) text!: string;

  @ApiProperty({ description: 'Made up by the client; a repeat with the same id is not sent twice' }) @Matches(CLIENT_ID) clientId!: string;
}

export const FOUND = ['NEW', 'OPEN', 'TEAMMATE', 'HIDDEN', 'OWN'] as const;

/** Another chat of this customer that the person can open. */
export class OtherChatDto {
  @ApiProperty() conversationId!: string;
  @ApiProperty() whatsappNumberId!: string;
}

export class LookUpDto {
  @ApiProperty({
    enum: FOUND,
    description:
      'NEW: no chat on this number yet. OPEN: one that this person can open. TEAMMATE: one that they cannot see. ' +
      'HIDDEN: the customer hides their phone number, and this number cannot reach them. OWN: a number of this workspace',
  })
  kind!: (typeof FOUND)[number];
  @ApiProperty({ type: [OtherChatDto], description: 'Their chats that this person can open, the newest first' }) chats!: OtherChatDto[];
  @ApiProperty({ description: 'With NEW: a teammate has a chat with them on another number. Nothing more is said about it' }) isElsewhere!: boolean;
  @ApiProperty({ nullable: true, type: String, description: 'With OWN, when this person works on that number' }) ownNumberId!: string | null;
  @ApiProperty({ type: ConversationContactDto, nullable: true, description: 'Who it is, when this person can see a chat with them' })
  contact!: ConversationContactDto | null;
  @ApiProperty({ description: 'WhatsApp delivers no advertising to people in the United States' }) isInUnitedStates!: boolean;
}

/** An approved message for somebody new, or why it cannot be sent yet. */
export class FirstChoiceDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: ApprovedPurpose, nullable: true }) purpose!: ApprovedPurpose | null;
  @ApiProperty({ enum: APPROVED_STATES }) state!: ApprovedState;
  @ApiProperty() isAdvertising!: boolean;
  @ApiProperty({ description: 'Empty until it can be sent' }) text!: string;
  @ApiProperty({ description: 'For each blank, by its name' }) examples!: Record<string, string>;
  @ApiProperty({ description: 'It becomes advertising soon' }) turns!: boolean;
  @ApiProperty({ nullable: true, type: Date }) changesAt!: Date | null;
  @ApiProperty({ nullable: true, type: Date }) pausedUntil!: Date | null;
}

export class NewChatNumberDto {
  @ApiProperty() whatsappNumberId!: string;
  @ApiProperty({ description: 'WhatsApp lets nobody write to somebody new from it today' }) limitReached!: boolean;
  @ApiProperty({ type: [FirstChoiceDto] }) messages!: FirstChoiceDto[];
}

export class NewChatOptionsDto {
  @ApiProperty({ description: 'This person was told what approved messages are' }) isKnown!: boolean;
  @ApiProperty({ type: [NewChatNumberDto], description: 'The official numbers that this person works on' }) numbers!: NewChatNumberDto[];
}

export class PersonDto {
  @ApiProperty({ type: ConversationContactDto }) contact!: ConversationContactDto;
  @ApiProperty({ type: [OtherChatDto] }) chats!: OtherChatDto[];
}

export class StartedChatDto {
  @ApiProperty() conversationId!: string;
  @ApiProperty({ type: MessageDto }) message!: MessageDto;
}

export class PermissionDto {
  @ApiProperty() at!: Date;
  @ApiProperty({ nullable: true, type: String, description: 'Null when their account was deleted' }) userId!: string | null;
  @ApiProperty({ nullable: true, type: String }) name!: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'The number it was said for. Null when that was removed' }) whatsappNumberId!: string | null;
}
