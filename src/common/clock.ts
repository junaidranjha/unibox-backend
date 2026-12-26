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
