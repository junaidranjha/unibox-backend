import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ConversationStatus, OutageResult } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { AsSent } from 'src/common/as-sent.decorator';
import { PaginationQueryDto } from 'src/common/dto/pagination.dto';
import { APP_NAME } from 'src/common/brand';
import type { Automatic } from 'src/number-hours/automatic';

export class HiddenNumberDto {
  @ApiProperty({ description: "The end of WhatsApp's id, to tell apart customers without any name" }) tail!: string;
  @ApiProperty({ nullable: true, type: Date, description: 'When somebody asked for the number' }) askedAt!: Date | null;
  @ApiProperty({ description: 'Sharing it changes nothing now: it belongs to their other chat, which waits to be joined with this one' }) waits!: boolean;
}

export class ConversationContactDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'Phone number without the +. Empty when `hidden` is set' }) waId!: string;
  @ApiPropertyOptional({ type: HiddenNumberDto, description: 'Set for a customer who hides their phone number' })
  hidden?: HiddenNumberDto | null;
  @ApiPropertyOptional({ description: 'Chosen by the customer, without the @' }) username?: string | null;
  @ApiPropertyOptional({ description: 'They hid the number, somebody asked for it, and we have it now' }) numberShared?: boolean;
  @ApiPropertyOptional({ description: 'Set by the team' }) name?: string | null;
  @ApiPropertyOptional({ description: 'Saved in the contact list of the phone behind this number' })
  phoneBookName?: string | null;
  @ApiPropertyOptional({ description: 'Chosen by the customer in WhatsApp' }) profileName?: string | null;
}

export class ConversationAssignmentDto {
  @ApiProperty() userId!: string;
  @ApiProperty() userName!: string;
  @ApiProperty() assignedAt!: Date;
  @ApiPropertyOptional({ description: 'Who gave it to them. Null when they took it, or it was automatic' })
  givenById?: string | null;
  @ApiPropertyOptional() givenByName?: string | null;
  @ApiProperty({ description: 'Given to them, and they have not opened it since' }) isNew!: boolean;
}

export class ReminderDto {
  @ApiProperty({ description: 'Always whoever has the chat' }) userId!: string;
  @ApiProperty() userName!: string;
  @ApiProperty() at!: Date;
  @ApiProperty() setAt!: Date;
  @ApiProperty({ nullable: true, type: Date, description: 'The time has come, and they have not opened the chat since' })
  returnedAt!: Date | null;
}

export class LabelDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
}

export class NoteDto {
  @ApiProperty() id!: string;
  @ApiProperty() conversationId!: string;
  @ApiProperty() text!: string;
  @ApiProperty() authorId!: string;
  @ApiProperty() authorName!: string;
  @ApiProperty({ type: [String] }) mentionedUserIds!: string[];
  @ApiProperty() createdAt!: Date;
}

export class UnreadMarkDto {
  @ApiPropertyOptional({
    description: 'Only they clear it by opening the chat. Null when they can no longer see it: then anybody does',
  })
  userId?: string | null;
  @ApiPropertyOptional() userName?: string | null;
}

const AUTOMATIC: Automatic[] = ['WELCOME', 'AWAY', 'PHONE'];

export class LastMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['INBOUND', 'OUTBOUND'] }) direction!: 'INBOUND' | 'OUTBOUND';
  @ApiProperty() status!: string;
  @ApiProperty({ description: 'FAILED, but it may have reached the customer' }) unconfirmed!: boolean;
  @ApiPropertyOptional() sentByUserId?: string | null;
  @ApiPropertyOptional() senderName?: string | null;
  @ApiProperty({ enum: AUTOMATIC, nullable: true, description: 'Nobody typed it' }) automatic!: Automatic | null;
}

export class LastNoteDto {
  @ApiProperty() text!: string;
  @ApiProperty() authorId!: string;
  @ApiProperty() authorName!: string;
  @ApiProperty() createdAt!: Date;
}

export const REPLY_BLOCKS = ['TOO_LATE', 'NOT_YET', 'NOT_SINCE', 'REFUSED'] as const;
export type ReplyBlock = (typeof REPLY_BLOCKS)[number];

/** A time in which the number of a chat did not work, so messages may be missing in it. */
export class ChatGapDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'The last message that arrived on the number before it' }) from!: Date;
  @ApiProperty() to!: Date;
  @ApiProperty({ enum: OutageResult }) result!: OutageResult;
  @ApiProperty({ nullable: true, type: Date, description: 'When somebody looked on the phone' }) checkedAt!: Date | null;
  @ApiProperty({ nullable: true, type: String }) checkedByName!: string | null;
}

export class ReminderEventDto {
  @ApiProperty({ nullable: true, type: String, description: 'Who had set it. Null when their account is gone' }) userId!: string | null;
  @ApiProperty({ nullable: true, type: String }) userName!: string | null;
  @ApiProperty({ nullable: true, type: Date, description: 'When they had set it' }) askedAt!: Date | null;
  @ApiProperty({ nullable: true, type: String, description: 'Who removed it, for REMINDER_REMOVED' }) byUserId!: string | null;
  @ApiProperty({ nullable: true, type: String }) byUserName!: string | null;
}

/** Something that happened to a chat besides messages. */
export class ChatEventDto {
  @ApiProperty() id!: string;
  @ApiProperty({
    description:
      'About the customer: NUMBER_HIDDEN, NUMBER_CHANGED, SECOND_CHAT, JOIN_LATER, JOINED. About a reminder: REMINDER_DUE (its time came), ' +
      'REMINDER_EARLY (the customer wrote before), REMINDER_REMOVED (somebody else removed it). Or one that this version does not know yet',
  })
  kind!: string;
  @ApiProperty() at!: Date;
  @ApiPropertyOptional({ type: ReminderEventDto, description: 'Only about a reminder' }) reminder?: ReminderEventDto;
}

export class ConversationDto {
  @ApiPropertyOptional({ description: 'Changes when something new happened to the chat (see its events)' }) lastEventId?: string | null;
  @ApiProperty() id!: string;
  @ApiProperty() whatsappNumberId!: string;
  @ApiProperty({ enum: ConversationStatus }) status!: ConversationStatus;
  @ApiPropertyOptional() lastMessageAt?: Date | null;
  @ApiPropertyOptional() lastMessagePreview?: string | null;
  @ApiPropertyOptional({ type: LastMessageDto }) lastMessage?: LastMessageDto | null;
  @ApiPropertyOptional({ type: LastNoteDto, description: 'Only when newer than the last message' })
  lastNote?: LastNoteDto | null;
  @ApiProperty() unreadCount!: number;
  @ApiPropertyOptional({ type: UnreadMarkDto, description: 'Somebody marked the chat as unread, whatever unreadCount says' })
  unreadMark?: UnreadMarkDto | null;
  @ApiPropertyOptional({ description: 'Since when the customer has been waiting for a reply' })
  waitingSince?: Date | null;
  @ApiProperty({
    description:
      'False when WhatsApp would refuse a reply from here, because the customer has not written to this connected number in the last 24 hours. Always true for QR numbers; notes always work',
  })
  canReply!: boolean;
  @ApiPropertyOptional({ description: 'When canReply ends, unless the customer writes again' })
  canReplyUntil?: Date | null;
  @ApiPropertyOptional({
    enum: REPLY_BLOCKS,
    description:
      'Why canReply is false. TOO_LATE: the last 24 hours are over. NOT_YET: the customer has not written since the number was connected. NOT_SINCE: not since it was connected again, only for numbers that are also used in the WhatsApp Business app. REFUSED: WhatsApp refused a reply although the customer wrote in time',
  })
  replyBlock?: ReplyBlock | null;
  @ApiProperty({ type: [LabelDto] }) labels!: LabelDto[];
  @ApiProperty({ type: ConversationContactDto }) contact!: ConversationContactDto;
  @ApiPropertyOptional({ type: ConversationAssignmentDto })
  assignment?: ConversationAssignmentDto | null;
  @ApiPropertyOptional({ type: ReminderDto, description: 'Until then the chat is only in the list of reminders, unless waitingSince is set' })
  reminder?: ReminderDto | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
  @ApiPropertyOptional({ description: 'Search only: the newest message text that matched' })
  matchedText?: string;
}

export class ConversationCountsDto {
  @ApiProperty({ description: 'Unread chats per number id, also those marked as unread' }) unreadByNumber!: Record<string, number>;
  @ApiProperty() unread!: number;
  @ApiProperty() needsReply!: number;
  @ApiProperty({ description: 'Chats given to you that you have not opened since, per number id' })
  givenByNumber!: Record<string, number>;
  @ApiProperty({ description: 'Chats that are unread, given to you and not opened, or both' })
  attention!: number;
  @ApiProperty({ type: [String], description: 'Chats with a note that mentions you, not yet opened' })
  mentions!: string[];
  @ApiProperty({ description: 'Chats with a reminder that is still to come, per number id' })
  remindersByNumber!: Record<string, number>;
}

/** `reminders`: chats that come back later, the next one first. The other lists and counts leave those out. */
export const CONVERSATION_SCOPES = ['all', 'mine', 'unassigned', 'needs-reply', 'reminders'] as const;

export class ListConversationsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() whatsappNumberId?: string;
  @ApiPropertyOptional({ enum: ConversationStatus })
  @IsOptional()
  @IsEnum(ConversationStatus)
  status?: ConversationStatus;

  @ApiPropertyOptional({ enum: CONVERSATION_SCOPES, default: 'all' })
  @IsOptional()
  @IsIn(CONVERSATION_SCOPES)
  scope?: (typeof CONVERSATION_SCOPES)[number];

  @ApiPropertyOptional({ description: 'Name, phone number, label or words from messages and notes' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class SharedLocationDto {
  @ApiProperty() latitude!: number;
  @ApiProperty() longitude!: number;
  @ApiProperty({ nullable: true, type: String }) name!: string | null;
  @ApiProperty({ nullable: true, type: String }) address!: string | null;
}

export class SharedContactDto {
  @ApiProperty({ nullable: true, type: String }) name!: string | null;
  @ApiProperty({ type: [String] }) phones!: string[];
  @ApiProperty({
    description: 'contact_request: a customer shared their own number after a button asked for it. other: shared in the chat.',
    enum: ['contact_request', 'other'],
    nullable: true,
  })
  origin!: 'contact_request' | 'other' | null;
}

export class QuotedMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['INBOUND', 'OUTBOUND'] }) direction!: 'INBOUND' | 'OUTBOUND';
  @ApiProperty() type!: string;
  @ApiPropertyOptional() text?: string | null;
  @ApiPropertyOptional() label?: string | null;
  @ApiPropertyOptional() mediaUrl?: string | null;
  @ApiPropertyOptional() sentByUserId?: string | null;
  @ApiPropertyOptional() senderName?: string | null;
  @ApiProperty({ enum: AUTOMATIC, nullable: true, description: 'Nobody typed it' }) automatic!: Automatic | null;
  @ApiProperty() createdAt!: Date;
}

export class QuoteDto {
  @ApiProperty({ nullable: true, type: QuotedMessageDto, description: 'Null when it was deleted, or never reached us' })
  message!: QuotedMessageDto | null;
}

export class ReactionByDto {
  @ApiProperty({ nullable: true, type: String }) userId!: string | null;
  @ApiProperty({ nullable: true, type: String }) name!: string | null;
}

/** An approved message, as it was sent. */
export class SentApprovedDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'What was put into each blank, by its name' }) values!: Record<string, string>;
  @ApiProperty({ description: 'What the person who sent it was told: Meta charges it as advertising' }) isAdvertising!: boolean;
}

export class MessageDto {
  @ApiProperty() id!: string;
  @ApiProperty() conversationId!: string;
  @ApiProperty({ enum: ['INBOUND', 'OUTBOUND'] }) direction!: 'INBOUND' | 'OUTBOUND';
  @ApiProperty() type!: string;
  @ApiPropertyOptional() text?: string | null;
  @ApiPropertyOptional({ description: 'What to show when there is no text, e.g. "Missed voice call"' })
  label?: string | null;
  @ApiProperty({ description: 'Its writer deleted it in WhatsApp' }) deleted!: boolean;
  @ApiPropertyOptional({ type: SharedLocationDto }) location?: SharedLocationDto | null;
  @ApiProperty({ type: [SharedContactDto], description: 'Contact cards' }) contacts!: SharedContactDto[];
  @ApiPropertyOptional({ description: 'Emoji the customer gave this message' }) customerReaction?: string | null;
  @ApiPropertyOptional({ description: 'Emoji this number gave it, here or on the phone' }) ownReaction?: string | null;
  @ApiPropertyOptional({ type: ReactionByDto, description: 'Who gave ownReaction. Null when it was made on the phone' })
  ownReactionBy?: ReactionByDto | null;
  @ApiPropertyOptional({ description: "Ours, with WhatsApp's button that shares the customer's phone number" }) asksForNumber?: boolean;
  @ApiPropertyOptional({ type: SentApprovedDto, description: 'Ours, from the approved messages' }) approved?: SentApprovedDto;
  @ApiPropertyOptional({ type: QuoteDto, description: 'The message this one answers' }) quote?: QuoteDto | null;
  @ApiPropertyOptional({ description: 'Only when sending an answer to one message: how many newer ones have no answer yet' })
  stillWaiting?: number;
  @ApiPropertyOptional() mediaUrl?: string | null;
  @ApiPropertyOptional() fileName?: string | null;
  @ApiProperty() status!: string;
  @ApiPropertyOptional({ description: 'Why it failed, in plain words' }) errorMessage?: string | null;
  @ApiProperty({ description: 'FAILED, but it may have reached the customer' }) unconfirmed!: boolean;
  @ApiProperty({ description: 'True when sending again cannot create a duplicate' }) canRetry!: boolean;
  @ApiPropertyOptional() clientId?: string | null;
  @ApiPropertyOptional() sentByUserId?: string | null;
  @ApiPropertyOptional({ description: `Null when it was sent outside ${APP_NAME}, e.g. from the phone` })
  senderName?: string | null;
  @ApiProperty({ enum: AUTOMATIC, nullable: true, description: 'Nobody typed it, so the customer still waits. PHONE: probably, going by the time' })
  automatic!: Automatic | null;
  @ApiPropertyOptional({ description: 'When the text was last changed in WhatsApp' }) editedAt?: Date | null;
  @ApiProperty() createdAt!: Date;
}

export class ListMessagesQueryDto {
  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 50;

  @ApiPropertyOptional({ description: 'Return messages older than this message id' })
  @IsOptional()
  @IsString()
  before?: string;

  @ApiPropertyOptional({
    description: 'Go straight back to this message: everything from it on, up to `before`. At most the newest 1000 of it, and `limit` does not count.',
  })
  @IsOptional()
  @IsString()
  from?: string;
}

export const CLIENT_ID = /^[\w-]{8,64}$/;

export class SendMessageDto {
  @ApiProperty({ example: 'Hello 👋' })
  @IsString()
  @MaxLength(4096)
  text!: string;

  @ApiPropertyOptional({ description: 'Made up by the client; a repeat with the same id is not sent twice' })
  @IsOptional()
  @Matches(CLIENT_ID)
  clientId?: string;

  @ApiPropertyOptional({ description: 'Id of the message in this chat to quote' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  replyTo?: string;

  @ApiPropertyOptional({ description: "With WhatsApp's button that shares the customer's phone number. Once per chat" })
  @IsOptional()
  @AsSent()
  @IsBoolean()
  asksForNumber?: boolean;
}

export class SendMediaDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  caption?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(CLIENT_ID)
  clientId?: string;

  @ApiPropertyOptional({ description: 'Id of the message in this chat to quote' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  replyTo?: string;
}

export class ReactDto {
  @ApiProperty({ nullable: true, type: String, description: 'One emoji, or null to take the reaction back' })
  @ValidateIf((dto: ReactDto) => dto.emoji !== null)
  @IsString()
  @MaxLength(64)
  emoji!: string | null;

  @ApiPropertyOptional({ description: 'Give back the reaction that yours replaced or took away. `emoji` is that one' })
  @IsOptional()
  @IsBoolean()
  undo?: boolean;
}

export class UpdateUnreadDto {
  @ApiProperty({ description: 'Set or remove your own mark. The mark of somebody else stays' })
  @IsBoolean()
  marked!: boolean;

  @ApiPropertyOptional({
    description: 'Unread messages: 0 to mark them as read, or as many as there were to undo that',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000)
  count?: number;
}

export class UpdateStatusDto {
  @ApiProperty({ enum: ConversationStatus })
  @IsEnum(ConversationStatus)
  status!: ConversationStatus;
}

export class CreateNoteDto {
  @ApiProperty()
  @IsString()
  @MaxLength(4000)
  text!: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  mentionedUserIds?: string[];
}

export class MentionableDto {
  @ApiProperty() userId!: string;
  @ApiProperty() name!: string;
}

export class AssignConversationDto {
  @ApiPropertyOptional({ description: 'User id to assign; omit for round-robin auto-assign' })
  @IsOptional()
  @IsString()
  userId?: string;
}
