import { Injectable } from '@nestjs/common';
import { Subject, type Observable } from 'rxjs';

export interface SessionRevocation {
  userId: string;
  /** When set, only sessions in this organization end. When absent, all of the user's sessions end. */
  organizationId?: string;
}

/**
 * Lets auth and membership code end live sockets without depending on the realtime module,
 * which itself imports AuthModule.
 */
@Injectable()
export class SessionEventsService {
  private readonly subject = new Subject<SessionRevocation>();
  readonly revoked$: Observable<SessionRevocation> = this.subject.asObservable();

  revoke(revocation: SessionRevocation): void {
    this.subject.next(revocation);
  }
}
