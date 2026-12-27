import { Module } from '@nestjs/common';
import { FirstStepsController } from './first-steps.controller';
import { FirstStepsService } from './first-steps.service';

@Module({ providers: [FirstStepsService], controllers: [FirstStepsController] })
export class FirstStepsModule {}
