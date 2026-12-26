import { ApiProperty } from '@nestjs/swagger';
import { OutageResult, TestAnswer } from '@prisma/client';
import { IsDateString, IsIn, IsString } from 'class-validator';
import { Cause } from '../number-outages';
import { WhatsAppNumberDto } from './whatsapp-number.dto';

/** Somebody's test message that did not arrive. */
export class FailedTestDto {
  @ApiProperty() sentAt!: Date;
  @ApiProperty({ nullable: true, type: String }) byId!: string | null;
  @ApiProperty({ nullable: true, type: String }) byName!: string | null;
}

/** Owners and admins who got an email about it, or get one at that time if the number is not back by then. */
export class OutageEmailDto {
  @ApiProperty() at!: Date;
  @ApiProperty() isSent!: boolean;
  @ApiProperty({ type: [String] }) userIds!: string[];
}

/** A number that stopped working by itself and has not come back. It can be connected all the same. */
export class NumberOutageDto {
  @ApiProperty() id!: string;
  @ApiProperty({
    enum: Cause,
    description:
      'ACCESS: Meta does not accept the access token, so nobody can send, but messages still arrive. BLOCKED: WhatsApp does not let it send, messages still arrive. TEST: connected, but a test message did not arrive. UNPROVEN: connected again after such a test, and no message has arrived yet',
  })
  cause!: Cause;
  @ApiProperty({ type: OutageEmailDto, nullable: true }) email!: OutageEmailDto | null;
  @ApiProperty() since!: Date;
  @ApiProperty({ nullable: true, type: Date, description: 'BLOCKED: when it ends, if WhatsApp said so' })
  until!: Date | null;
  @ApiProperty({ nullable: true, type: FailedTestDto, description: 'TEST and UNPROVEN: the last test that did not arrive' })
  test!: FailedTestDto | null;
  @ApiProperty({ nullable: true, type: Date, description: 'When somebody last asked the owners and admins to look' })
  askedAt!: Date | null;
  @ApiProperty({ nullable: true, type: String }) askedById!: string | null;
  @ApiProperty({ nullable: true, type: String }) askedByName!: string | null;
  @ApiProperty({ description: 'False for an hour after somebody asked' }) canAsk!: boolean;
  @ApiProperty({ description: 'You closed the notice about it' }) isHidden!: boolean;
}

/** The last time a number did not work, and what came back of the messages from then. For seven days. */
export class NumberGapDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: Cause, description: 'Why it had stopped' }) cause!: Cause;
  @ApiProperty({ description: 'The last message before it. Messages may be missing from here on' }) from!: Date;
  @ApiProperty() to!: Date;
  @ApiProperty({
    enum: OutageResult,
    description:
      'ALL: everything the phone has. PART: what we could get, some chats were left out. NOT_SHARED: Meta says the chats were not shared. NOTHING: nothing was fetched, or it stopped halfway',
  })
  result!: OutageResult;
  @ApiProperty({ description: 'Customers in your chats who wrote in that time, as far as we know' }) wrote!: number;
  @ApiProperty({ description: 'Those of them who still wait for an answer' }) waiting!: number;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The owner or admin who looks on the phone. Null when nobody does, or the number has no phone',
  })
  checkerId!: string | null;
  @ApiProperty({ nullable: true, type: String }) checkerName!: string | null;
  @ApiProperty({ description: 'You closed the notice about it' }) isHidden!: boolean;
}

/** Connected, but nothing arrives at a time when customers usually write. Only a suspicion. */
export class QuietNumberDto {
  @ApiProperty({ description: 'The last message that arrived' }) since!: Date;
  @ApiProperty({ description: 'You closed the notice about it, not long ago' }) isHidden!: boolean;
}

export const TEST_NOTICES = ['LATE', 'ARRIVED'] as const;
export type TestNotice = (typeof TEST_NOTICES)[number];

/** A test message of the last 24 hours: yours when it still matters to you, otherwise the last one of anybody. */
export class NumberTestDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'When they said that they had sent it' }) sentAt!: Date;
  @ApiProperty({ description: 'We wait for it until then, and ask about the ticks after that' }) waitUntil!: Date;
  @ApiProperty({ nullable: true, type: String }) byId!: string | null;
  @ApiProperty({ nullable: true, type: String }) byName!: string | null;
  @ApiProperty({ nullable: true, enum: TestAnswer, description: 'What the phone showed when it had not arrived' })
  answer!: TestAnswer | null;
  @ApiProperty({ nullable: true, type: Date }) arrivedAt!: Date | null;
  @ApiProperty({ description: 'With its arrival the number receives again: a test before had failed' })
  isAgain!: boolean;
  @ApiProperty({ enum: TEST_NOTICES, isArray: true, description: 'Notices about it that you closed' })
  hidden!: TestNotice[];
}

/** A number in your list, with what you should know about it. */
export class ListedNumberDto extends WhatsAppNumberDto {
  @ApiProperty({ type: NumberOutageDto, nullable: true }) outage!: NumberOutageDto | null;
  @ApiProperty({ type: NumberGapDto, nullable: true }) gap!: NumberGapDto | null;
  @ApiProperty({ type: QuietNumberDto, nullable: true }) quiet!: QuietNumberDto | null;
  @ApiProperty({ type: NumberTestDto, nullable: true }) test!: NumberTestDto | null;
}

const STATES = [...Object.values(Cause), ...Object.values(OutageResult)];

export class HideNoticeDto {
  @ApiProperty() @IsString() outageId!: string;
  @ApiProperty({ enum: STATES, description: 'The cause or result that the notice showed' })
  @IsIn(STATES)
  state!: string;
}

export class SetCheckerDto {
  @ApiProperty() @IsString() outageId!: string;
  @ApiProperty({ description: 'An owner or admin' }) @IsString() userId!: string;
}

export class GapCheckedDto {
  @ApiProperty() @IsString() outageId!: string;
}

export class HideQuietDto {
  @ApiProperty({ description: '`since` of the notice' }) @IsDateString() since!: string;
}

export class HideTestDto {
  @ApiProperty() @IsString() testId!: string;
  @ApiProperty({ enum: TEST_NOTICES }) @IsIn(TEST_NOTICES) notice!: TestNotice;
}

export class TestIdDto {
  @ApiProperty() @IsString() testId!: string;
}

export class AnswerTestDto extends TestIdDto {
  @ApiProperty({ enum: TestAnswer, description: 'What the phone shows beside the message' })
  @IsIn(Object.values(TestAnswer))
  ticks!: TestAnswer;
}
