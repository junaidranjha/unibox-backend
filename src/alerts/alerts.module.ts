import { Module } from '@nestjs/common';
import { AlertsController } from './alerts.controller';
import { AlertsService } from './alerts.service';
import { WaitingEmailsService } from './waiting-emails.service';

@Module({ providers: [AlertsService, WaitingEmailsService], controllers: [AlertsController] })
export class AlertsModule {}
