import { ApiProperty } from '@nestjs/swagger';
import { FirstSteps } from '@prisma/client';
import { IsBoolean, IsEnum } from 'class-validator';

export const APPROVED_STEPS = ['NONE', 'SENT', 'READY', 'REFUSED'] as const;
export type ApprovedStep = (typeof APPROVED_STEPS)[number];

/** What a new person has done already, as it really happened. Numbers and pop-ups are known to the app itself. */
export class FirstStepsDto {
  @ApiProperty({ description: 'You have answered a customer from here' }) hasReplied!: boolean;
  @ApiProperty({ description: 'You have changed how you are told about messages' }) hasChosenAlerts!: boolean;
  @ApiProperty({ description: 'Everybody else in the workspace' }) others!: number;
  @ApiProperty({ nullable: true, type: String, description: 'Their name, if it is only one' }) otherName!: string | null;
  @ApiProperty({ description: 'Invites that somebody can still accept. 0 for agents' }) invited!: number;
  @ApiProperty({ description: 'Somebody said that nobody else will join' }) worksAlone!: boolean;
  @ApiProperty({
    enum: APPROVED_STEPS,
    nullable: true,
    description: 'The best of the approved messages. Null for agents, and while there are none in this app',
  })
  approved!: ApprovedStep | null;
}

export class MyFirstStepsDto {
  @ApiProperty({ enum: FirstSteps, nullable: true, description: 'Null: joined before there were first steps' })
  state!: FirstSteps | null;
  @ApiProperty({ type: FirstStepsDto, nullable: true, description: 'Only while they are open or hidden' })
  steps!: FirstStepsDto | null;
}

export class UpdateFirstStepsDto {
  @ApiProperty({ enum: FirstSteps }) @IsEnum(FirstSteps) state!: FirstSteps;
}

export class WorksAloneDto {
  @ApiProperty() @IsBoolean() worksAlone!: boolean;
}
