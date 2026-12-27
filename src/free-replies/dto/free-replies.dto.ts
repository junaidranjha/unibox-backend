import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { FREE_STATES, type FreeState } from '../free-replies';

/** One official number. A number that is not in the list has no limit. */
export class FreeRepliesDto {
  @ApiProperty() numberId!: string;
  @ApiProperty({
    enum: FREE_STATES,
    description:
      'LOW and ENDING: from 200 and from 50 left. OUT: used up, and it is not known whether Meta has a payment method. REFUSED: Meta did not deliver a reply. PAID: used up, and Meta charges. UNKNOWN: not counted right now, so do not show a number',
  })
  state!: FreeState;
  @ApiProperty({ description: 'Of the 1,000 this month, as far as we know' }) used!: number;
  @ApiProperty({ description: 'On the clock of the account at Meta, like "2026-12"' }) month!: string;
  @ApiProperty({ description: 'When they start again' }) endsAt!: Date;
  @ApiProperty({ nullable: true, type: Date, description: 'Counted only since then, so there may be fewer left' })
  countedFrom!: Date | null;
  @ApiProperty({ description: 'Somebody said so, or Meta charged for a reply' }) hasPayment!: boolean;
  @ApiProperty({ description: 'You have closed this notice above the inbox' }) isHidden!: boolean;
  @ApiProperty({ nullable: true, type: Date, description: 'When somebody asked the owners and admins to look at it, in the last hour' })
  askedAt!: Date | null;
  @ApiProperty({ nullable: true, type: String }) askedById!: string | null;
  @ApiProperty({ nullable: true, type: String }) askedByName!: string | null;
}

export class HideFreeRepliesDto {
  @ApiProperty({ enum: FREE_STATES, description: 'What you saw' }) @IsIn(FREE_STATES) state!: FreeState;
}
