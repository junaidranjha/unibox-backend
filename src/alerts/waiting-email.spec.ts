import { waitingEmail } from './waiting-email';

const email = (more: object = {}) =>
  waitingEmail({
    to: 'a@x.test',
    total: 3,
    numbers: [
      { name: 'Events', customers: 1, since: new Date('2026-07-23T13:15:00Z') },
      { name: 'Bookings', customers: 2, since: new Date('2026-07-22T08:05:00Z') },
    ],
    away: 15,
    timeZone: 'Europe/London',
    frontendUrl: 'https://app.test',
    now: new Date('2026-07-23T13:30:00Z'),
    ...more,
  });

it('says how many wait on which number, and since when', () => {
  expect(email()).toEqual({
    to: 'a@x.test',
    subject: '3 customers are waiting for an answer',
    title: '3 customers are waiting for an answer',
    lines: [
      'You have not used ingeniousTrio for 15 minutes or more.',
      'We leave out names and messages, because more people may read this mailbox. No more emails about waiting customers until you are back.',
    ],
    facts: [
      ['Bookings', '2 customers, the first since 22 July, 09:05'],
      ['Events', '1 customer, waiting since 14:15'],
    ],
    button: { label: 'Open the inbox', url: 'https://app.test/inbox' },
    link: { label: 'Change my alerts', url: 'https://app.test/settings#alerts' },
  });
});

it('speaks of one customer, and of one hour', () => {
  const { subject, lines, facts } = email({ total: 1, numbers: [{ name: 'Events', customers: 1, since: new Date('2026-07-23T12:15:00Z') }], away: 60, timeZone: null });
  expect(subject).toBe('1 customer is waiting for an answer');
  expect(lines[0]).toBe('You have not used ingeniousTrio for 1 hour or more.');
  expect(facts).toEqual([['Events', '1 customer, waiting since 12:15 UTC']]);
});
