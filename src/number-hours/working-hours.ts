import type { NumberHours } from '@prisma/client';
import { wallClock } from 'src/common/clock';

/** One weekday. Times are "HH:MM" on the number's own clock; one before the time it belongs to is on the next day. */
export interface OpenDay {
  /** From 0, Sunday. */
  day: number;
  open: boolean;
  from: string;
  to: string;
  /** Open again after a break. Null: no break. */
  from2: string | null;
  to2: string | null;
}
/** First and last day, like "2026-12-25". */
export interface DaysOff {
  name: string;
  from: string;
  to: string;
}
export type Hours = Pick<NumberHours, 'isOn' | 'timeZone' | 'week' | 'daysOff'>;

export const weekOf = ({ week }: Pick<Hours, 'week'>): OpenDay[] => week as unknown as OpenDay[];
export const daysOffOf = ({ daysOff }: Pick<Hours, 'daysOff'>): DaysOff[] => daysOff as unknown as DaysOff[];

/** People put this in the away message. */
export const OPENING_TIME = '[opening time]';
/** Longer than any holiday. */
const FAR = 400;

/** From midnight to midnight is the whole day. */
export const isWholeDay = (from: string, to: string): boolean => from === '00:00' && to === '00:00';

/** Whether a time has no room for a message to arrive in: people must correct it. */
export function wrongDay({ from, to, from2, to2 }: OpenDay): string | null {
  const isEmpty = (a: string, b: string): boolean => a === b && !isWholeDay(a, b);
  if (from2 === null || to2 === null) return isEmpty(from, to) ? 'Opens and closes at the same time.' : null;
  if (isEmpty(from2, to2)) return 'Opens and closes at the same time.';
  return from < to && to < from2 ? null : 'The break must end after it begins.';
}

/** Whether customers can expect somebody at that moment. A number without working hours is always open. */
export function isOpen(hours: Hours | null | undefined, at: Date): boolean {
  if (!hours?.isOn) return true;
  const now = localTime(hours, at);
  return [-1, 0].some((n) => openings(hours, addDays(now, n)).some(([from, to]) => from <= now && now < to));
}

/**
 * What a customer who writes for the first time gets at that moment: never both. The page shows it before it is saved
 * (unibox-frontend/src/lib/working-hours.ts, compared in working-hours.page.spec.ts).
 */
export const firstAnswer = (hours: Hours & Pick<NumberHours, 'welcomeOn' | 'awayOn'>, at: Date): 'AWAY' | 'WELCOME' | null =>
  hours.isOn && hours.awayOn && !isOpen(hours, at) ? 'AWAY' : hours.welcomeOn ? 'WELCOME' : null;

/** When it closed, for a moment when it is closed: "2026-12-24T18:00" on its own clock. Null: it never opened. */
export function closedSince(hours: Hours, at: Date): string | null {
  const now = localTime(hours, at);
  for (let n = 0; n <= FAR; n++) {
    // An evening can end later than all of the next day, so look two days further back.
    const ends = [n, n + 1, n + 2].flatMap((back) => openings(hours, addDays(now, -back)).map(([, to]) => to)).filter((to) => to <= now);
    if (ends.length > 0) return ends.sort().at(-1)!;
  }
  return null;
}

/** When it opens again, on its own clock. Null: not that anybody knows. */
export function nextOpening(hours: Hours, at: Date): string | null {
  const now = localTime(hours, at);
  for (let n = 0; n <= FAR; n++) {
    const next = openings(hours, addDays(now, n)).find(([from]) => from > now);
    if (next) return next[0];
  }
  return null;
}

/** For customers: "tomorrow at 09:00". */
export function openingText(hours: Hours, at: Date): string {
  const next = nextOpening(hours, at);
  if (!next) return 'soon';
  const days = (Date.parse(`${next.slice(0, 10)}T00:00Z`) - Date.parse(`${localTime(hours, at).slice(0, 10)}T00:00Z`)) / 86_400_000;
  const show = (options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(`${next}Z`));
  const day =
    days === 0 ? 'today' : days === 1 ? 'tomorrow' : `on ${show(days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'long' })}`;
  return `${day} at ${next.slice(11)}`;
}

export const isDayOff = (hours: Hours, at: Date): boolean => isOff(hours, localTime(hours, at).slice(0, 10));

/** What a clock on the wall says there, in a form that sorts. */
export function localTime({ timeZone }: Pick<Hours, 'timeZone'>, at: Date): string {
  const { date, time } = wallClock(timeZone, at);
  return `${date}T${time}`;
}

const isOff = (hours: Hours, date: string): boolean => daysOffOf(hours).some((d) => d.from <= date && date <= d.to);

/** Opening times that begin on this day. One that ends after midnight belongs to the day it began. */
function openings(hours: Hours, date: string): [from: string, to: string][] {
  const day = weekOf(hours).find((d) => d.day === new Date(`${date}T00:00Z`).getUTCDay());
  if (!day?.open || isOff(hours, date)) return [];
  return [[day.from, day.to], [day.from2, day.to2]].flatMap(([from, to]): [string, string][] =>
    from && to ? [[`${date}T${from}`, `${to <= from ? addDays(date, 1) : date}T${to}`]] : [],
  );
}

/** Takes a day or a moment, and returns a day. */
function addDays(local: string, days: number): string {
  const date = new Date(`${local.slice(0, 10)}T00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
