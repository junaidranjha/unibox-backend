import { Module } from '@nestjs/common';
import { AlertsController } from './alerts.controller';
import { AlertsService } from './alerts.service';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { LiveAlertsService } from './live-alerts.service';
import { WaitingEmailsService } from './waiting-emails.service';

@Module({
  imports: [RealtimeModule],
  providers: [AlertsService, WaitingEmailsService, LiveAlertsService],
  controllers: [AlertsController],
  exports: [LiveAlertsService],
})
export class AlertsModule {}
