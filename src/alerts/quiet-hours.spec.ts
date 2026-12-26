import { isQuiet, type QuietDay } from './quiet-hours';

const LONDON = 'Europe/London';
const quiet = (days: Partial<QuietDay>[], at: string, timeZone: string | null = LONDON, quietKind = 'DAYS') =>
  isQuiet(
    { email: true, quiet: quietKind as never, quietDays: days.map((d) => ({ all: false, until: '08:00', from: '20:00', to: '08:00', ...d })) as never },
    timeZone,
    new Date(at),
  );
const [SUN, MON, FRI, SAT] = [0, 1, 5, 6].map((day) => ({ day }));

// July 2026: the 23rd is a Thursday. London is one hour ahead of UTC.
it.each([
  ['before the night', FRI, '2026-07-24T18:59:00Z', false],
  ['the night begins', FRI, '2026-07-24T19:00:00Z', true],
  ['after midnight', FRI, '2026-07-25T00:30:00Z', true],
  ['until eight', FRI, '2026-07-25T06:59:00Z', true],
  ['at eight', FRI, '2026-07-25T07:00:00Z', false],
  ['the night before that day', FRI, '2026-07-24T03:00:00Z', false],
  ['within one day', { ...MON, from: '12:00', to: '13:30' }, '2026-07-27T12:00:00Z', true],
  ['within one day, at its end', { ...MON, from: '12:00', to: '13:30' }, '2026-07-27T12:30:00Z', false],
  ['the same time on the next day', { ...MON, from: '12:00', to: '13:30' }, '2026-07-28T11:30:00Z', false],
  ['a whole day', { ...SUN, all: true }, '2026-07-25T23:00:00Z', true],
  ['a whole day, until eight on the next', { ...SUN, all: true }, '2026-07-27T06:59:00Z', true],
  ['a whole day, after that', { ...SUN, all: true }, '2026-07-27T07:00:00Z', false],
])('%s', (_, day, at, expected) => expect(quiet([day], at)).toBe(expected));

it('joins days that follow each other', () => {
  const weekend = [{ ...SAT, all: true, until: '00:00' }, { ...SUN, all: true }];
  for (const at of ['2026-07-24T23:00:00Z', '2026-07-25T22:59:00Z', '2026-07-26T02:00:00Z', '2026-07-27T06:00:00Z']) expect(quiet(weekend, at)).toBe(true);
  expect(quiet(weekend, '2026-07-24T22:59:00Z')).toBe(false);
});

it('follows the clock on the wall when it changes', () => {
  // Clocks go back on 25 October 2026 and forward on 28 March 2027, both Sundays, in the night of a Saturday.
  expect(quiet([SAT], '2026-10-25T07:59:00Z')).toBe(true);
  expect(quiet([SAT], '2026-10-25T08:00:00Z')).toBe(false);
  expect(quiet([SAT], '2027-03-28T06:59:00Z')).toBe(true);
  expect(quiet([SAT], '2027-03-28T07:00:00Z')).toBe(false);
});

it('is the clock of that person, and UTC while we do not know it', () => {
  const at = '2026-07-24T10:00:00Z'; // Friday, 22:00 in Auckland
  expect(quiet([FRI], at, 'Pacific/Auckland')).toBe(true);
  expect(quiet([FRI], at)).toBe(false);
  expect(quiet([FRI], '2026-07-24T19:30:00Z', null)).toBe(false);
  expect(quiet([FRI], '2026-07-24T20:00:00Z', null)).toBe(true);
});

it('counts only while days are chosen', () => {
  for (const kind of ['NEVER', 'CLOSED']) expect(quiet([{ ...FRI, all: true }], '2026-07-24T12:00:00Z', LONDON, kind)).toBe(false);
});
