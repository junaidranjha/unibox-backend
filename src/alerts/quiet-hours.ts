import { QuietHours, type NumberAlert } from '@prisma/client';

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
export type Alert = Pick<NumberAlert, 'email' | 'quiet' | 'quietDays'>;

/** For whoever never chose anything. */
export const ALERT_DEFAULTS = { email: true, quiet: QuietHours.NEVER, quietDays: [] } satisfies Alert;

export const quietDaysOf = ({ quietDays }: Pick<Alert, 'quietDays'>): QuietDay[] => quietDays as unknown as QuietDay[];

/** Whether this person wants no alerts about customers of a number at that moment, on their clock. */
export function isQuiet(alert: Alert, timeZone: string | null, at: Date): boolean {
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

/** What a clock on the wall says there. So a night in which clocks change starts and ends as chosen, too. */
function wallClock(timeZone: string | null, at: Date): { day: number; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone ?? 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)!.value;
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday')), time: `${part('hour')}:${part('minute')}` };
}
