import { QuietHours, type NumberAlert } from '@prisma/client';
import { wallClock } from 'src/common/clock';
import { isOpen, type Hours } from 'src/number-hours/working-hours';

/** One weekday that somebody chose to be quiet. Times are "HH:MM" on their own clock. */
export interface QuietDay {
  /** From 0, Sunday. */
  day: number;
  all: boolean;
  /** For a whole day: when it ends on the next one. */
  until: string;
  /** Otherwise. A time before `from` is on the next day. */
  from: string;
  to: string;
}
export type Alert = Pick<NumberAlert, 'sound' | 'popup' | 'email' | 'quiet' | 'quietDays'>;

/** For whoever never chose anything. */
export const ALERT_DEFAULTS = { sound: true, popup: true, email: true, quiet: QuietHours.NEVER, quietDays: [] } satisfies Alert;

export const quietDaysOf = ({ quietDays }: Pick<Alert, 'quietDays'>): QuietDay[] => quietDays as unknown as QuietDay[];

/**
 * Whether this person wants no alerts about customers of a number at that moment, on their clock. "When it is
 * closed" goes by the number's own clock, and a number without working hours is never closed.
 */
export function isQuiet(alert: Pick<Alert, 'quiet' | 'quietDays'>, timeZone: string | null, at: Date, hours: Hours | null): boolean {
  if (alert.quiet === QuietHours.CLOSED) return !isOpen(hours, at);
  if (alert.quiet !== QuietHours.DAYS) return false;
  const { day, time } = wallClock(timeZone, at);
  const days = quietDaysOf(alert);
  const today = days.find((d) => d.day === day);
  const yesterday = days.find((d) => d.day === (day + 6) % 7);
  return (
    (!!today && (today.all || (time >= today.from && (time < today.to || today.to < today.from)))) ||
    (!!yesterday && time < (yesterday.all ? yesterday.until : yesterday.to < yesterday.from ? yesterday.to : ''))
  );
}
