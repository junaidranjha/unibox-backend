import { Global, Module } from '@nestjs/common';
import { SessionEventsService } from './session-events.service';

@Global()
@Module({ providers: [SessionEventsService], exports: [SessionEventsService] })
export class SessionEventsModule {}
