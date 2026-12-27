import { closedSince, firstAnswer, isDayOff, isOpen, nextOpening, openingText, wrongDay, type DaysOff, type Hours, type OpenDay } from './working-hours';

const at = (iso: string) => new Date(iso);
const day = (day: number, more: Partial<OpenDay> = {}): OpenDay => ({ day, open: true, from: '09:00', to: '18:00', from2: null, to2: null, ...more });
/** Monday to Friday, nine to six, in London. */
const hours = (days: Partial<OpenDay>[] = [], more: Partial<{ isOn: boolean; timeZone: string; daysOff: DaysOff[] }> = {}): Hours => ({
  isOn: true, timeZone: 'Europe/London', daysOff: [] as never,
  week: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ ...day(d, { open: d > 0 && d < 6 }), ...days.find((x) => x.day === d) })) as never,
  ...(more as object),
});

// July 2026: the 23rd is a Thursday. London is one hour ahead of UTC.
it.each([
  ['before it opens', hours(), '2026-07-23T07:59:00Z', false],
  ['at nine', hours(), '2026-07-23T08:00:00Z', true],
  ['the last minute', hours(), '2026-07-23T16:59:59Z', true],
  ['at six', hours(), '2026-07-23T17:00:00Z', false],
  ['on a closed day', hours(), '2026-07-25T10:00:00Z', false],
  ['in the break', hours([{ day: 4, to: '13:00', from2: '14:00', to2: '18:00' }]), '2026-07-23T12:30:00Z', false],
  ['after the break', hours([{ day: 4, to: '13:00', from2: '14:00', to2: '18:00' }]), '2026-07-23T13:00:00Z', true],
  ['late in the night of Friday', hours([{ day: 5, from: '20:00', to: '02:00' }]), '2026-07-25T00:59:00Z', true],
  ['when that night ends', hours([{ day: 5, from: '20:00', to: '02:00' }]), '2026-07-25T01:00:00Z', false],
  ['the whole day, at midnight', hours([{ day: 4, from: '00:00', to: '00:00' }]), '2026-07-22T23:00:00Z', true],
  ['the whole day, its last minute', hours([{ day: 4, from: '00:00', to: '00:00' }]), '2026-07-23T22:59:00Z', true],
  ['the whole day, the next midnight', hours([{ day: 4, from: '00:00', to: '00:00' }]), '2026-07-23T23:00:00Z', false],
  ['on a day off', hours([], { daysOff: [{ name: 'Party', from: '2026-07-22', to: '2026-07-23' }] }), '2026-07-23T10:00:00Z', false],
  ['the evening before a day off runs on', hours([{ day: 3, from: '20:00', to: '02:00' }], { daysOff: [{ name: '', from: '2026-07-23', to: '2026-07-23' }] }), '2026-07-23T00:30:00Z', true],
  ['turned off, so always open', hours([], { isOn: false }), '2026-07-25T10:00:00Z', true],
  ['on its own clock', hours([], { timeZone: 'Asia/Karachi' }), '2026-07-23T04:00:00Z', true],
])('open or not: %s', (_, h, time, expected) => expect(isOpen(h, at(time))).toBe(expected));

it('is open when nobody ever set hours', () => expect(isOpen(null, new Date())).toBe(true));

it('opens and closes as the clock on the wall says, also when it changes', () => {
  const night = hours([{ day: 6, open: true, from: '20:00', to: '08:00' }]);
  // Clocks go back on 25 October 2026 and forward on 28 March 2027, both in the night of a Saturday.
  expect([at('2026-10-25T07:59:00Z'), at('2026-10-25T08:00:00Z')].map((t) => isOpen(night, t))).toEqual([true, false]);
  expect([at('2027-03-28T06:59:00Z'), at('2027-03-28T07:00:00Z')].map((t) => isOpen(night, t))).toEqual([true, false]);
  // Closed over the change: the same closing time before and after it.
  for (const t of ['2026-10-24T12:00:00Z', '2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z', '2026-10-26T08:59:00Z']) {
    expect(closedSince(hours(), at(t))).toBe('2026-10-23T18:00');
    expect(nextOpening(hours(), at(t))).toBe('2026-10-26T09:00');
  }
});

it('knows since when it is closed, and when it opens', () => {
  const weekend = at('2026-07-25T10:00:00Z');
  expect(closedSince(hours(), weekend)).toBe('2026-07-24T18:00');
  expect(nextOpening(hours(), weekend)).toBe('2026-07-27T09:00');
  const holiday = hours([], { daysOff: [{ name: 'Holiday', from: '2026-07-27', to: '2026-12-31' }] });
  expect(nextOpening(holiday, weekend)).toBe('2027-01-01T09:00');
  // Friday's short morning, but Thursday's night ended later.
  const overlap = hours([{ day: 4, from: '20:00', to: '03:00' }, { day: 5, from: '01:00', to: '02:00' }]);
  expect(closedSince(overlap, at('2026-07-24T10:00:00Z'))).toBe('2026-07-24T03:00');
  // Tuesday's night ended after all of Wednesday, seen on Thursday before it opens.
  const long = hours([{ day: 2, from: '22:00', to: '19:30' }, { day: 3, to: '16:30' }]);
  expect(closedSince(long, at('2026-07-23T00:30:00Z'))).toBe('2026-07-22T19:30');
  const never = hours([1, 2, 3, 4, 5].map((d) => ({ day: d, open: false })));
  expect([closedSince(never, weekend), nextOpening(never, weekend), openingText(never, weekend)]).toEqual([null, null, 'soon']);
});

it.each([
  ['2026-07-23T06:00:00Z', 'today at 09:00'],
  ['2026-07-23T19:00:00Z', 'tomorrow at 09:00'],
  ['2026-07-23T23:30:00Z', 'today at 09:00'], // past midnight there
  ['2026-07-24T18:00:00Z', 'on Monday at 09:00'],
])('tells customers at %s when it opens', (time, text) => expect(openingText(hours(), at(time))).toBe(text));

it('names the date when it is a week or more away', () => {
  const holiday = hours([], { daysOff: [{ name: '', from: '2026-07-20', to: '2026-08-07' }] });
  expect(openingText(holiday, at('2026-07-23T10:00:00Z'))).toBe('on 10 August at 09:00');
  expect(openingText(holiday, at('2026-08-03T10:00:00Z'))).toBe('on 10 August at 09:00');
  expect(openingText(holiday, at('2026-08-04T10:00:00Z'))).toBe('on Monday at 09:00');
});

it('finds hours that cannot be', () => {
  expect(wrongDay(day(1))).toBeNull();
  expect(wrongDay(day(1, { from: '20:00', to: '02:00' }))).toBeNull();
  expect(wrongDay(day(1, { from: '00:00', to: '00:00' }))).toBeNull();
  expect(wrongDay(day(1, { to: '13:00', from2: '14:00', to2: '02:00' }))).toBeNull();
  expect(wrongDay(day(1, { to: '09:00' }))).toMatch('same time');
  expect(wrongDay(day(1, { to: '13:00', from2: '14:00', to2: '14:00' }))).toMatch('same time');
  expect(wrongDay(day(1, { to: '14:00', from2: '14:00', to2: '18:00' }))).toMatch('break');
  expect(wrongDay(day(1, { to: '02:00', from2: '14:00', to2: '18:00' }))).toMatch('break');
});

it('knows its days off, on its own clock', () => {
  const h = hours([], { timeZone: 'Asia/Karachi', daysOff: [{ name: '', from: '2026-07-23', to: '2026-07-23' }] });
  expect(['2026-07-22T18:59:00Z', '2026-07-22T19:00:00Z', '2026-07-23T18:59:00Z', '2026-07-23T19:00:00Z'].map((t) => isDayOff(h, at(t)))).toEqual([false, true, true, false]);
});

it('sends a new customer one of the two, never both', () => {
  const [open, closed] = [at('2026-07-23T10:00:00Z'), at('2026-07-25T10:00:00Z')];
  const both = { ...hours(), welcomeOn: true, awayOn: true };
  expect([open, closed].map((t) => firstAnswer(both, t))).toEqual(['WELCOME', 'AWAY']);
  expect([open, closed].map((t) => firstAnswer({ ...both, awayOn: false }, t))).toEqual(['WELCOME', 'WELCOME']);
  expect([open, closed].map((t) => firstAnswer({ ...both, welcomeOn: false }, t))).toEqual([null, 'AWAY']);
  expect(firstAnswer({ ...both, isOn: false }, closed)).toBe('WELCOME');
});
