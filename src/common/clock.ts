/** Times as the reader's own clock shows them. Without knowing it, they say UTC. */
export function clockOf(timeZone: string | null) {
  const show = (at: Date, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat('en-GB', { ...options, timeZone: timeZone ?? 'UTC' }).format(at);
  const date = (at: Date): string => show(at, { day: 'numeric', month: 'long' });
  const time = (at: Date): string =>
    show(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) + (timeZone ? '' : ' UTC');
  const isToday = (at: Date, now: Date): boolean => date(at) === date(now);
  return {
    date,
    time,
    isToday,
    weekday: (at: Date): string => show(at, { weekday: 'long' }),
    /** "14:15", or "24 December, 14:15" on another day. */
    moment: (at: Date, now: Date): string => (isToday(at, now) ? time(at) : `${date(at)}, ${time(at)}`),
  };
}

/** What a clock on the wall says there. So a night in which clocks change starts and ends as chosen, too. */
export function wallClock(timeZone: string | null, at: Date): { date: string; day: number; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)!.value;
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday')),
    time: `${part('hour')}:${part('minute')}`,
  };
}

/** Browsers can know names that this server does not. */
export function isTimeZone(name: string): boolean {
  try {
    return !!new Intl.DateTimeFormat('en', { timeZone: name });
  } catch {
    return false;
  }
}
