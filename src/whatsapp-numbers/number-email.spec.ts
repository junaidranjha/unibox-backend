import { WhatsAppProvider } from '@prisma/client';
import { clearName, lostNumberEmail } from './number-email';

const NOW = new Date('2026-07-23T13:20:00Z'); // a Thursday, 14:20 in London
const at = new Date('2026-07-23T13:10:00Z');
const P = { id: 'n1', provider: WhatsAppProvider.META, onPhoneApp: true, displayPhone: '+442079460011' };
const M = { ...P, onPhoneApp: false };
const D = { ...M, provider: WhatsAppProvider.THREESIXTYDIALOG };

const email = (outage: object, more: object = {}) =>
  lostNumberEmail({
    number: P,
    name: 'Bookings',
    outage: { cause: 'PHONE_APP', linkedCause: null, startedAt: at, until: null, ...outage },
    to: 'a@x.test',
    timeZone: 'Europe/London',
    isAlone: false,
    isQrOn: true,
    frontendUrl: 'https://app.test',
    now: NOW,
    ...more,
  });
const facts = (mail: ReturnType<typeof email>) => Object.fromEntries(mail.facts!);

describe('the email about a lost number', () => {
  it('says when, why, what it means and what to do', () => {
    expect(email({})).toEqual({
      to: 'a@x.test',
      subject: 'Bookings lost its connection at 14:10',
      title: 'Bookings lost its connection at 14:10',
      lines: ['Bookings: +44 207 946 0011', 'Sent to owners and admins. One email for each time a number stops, also in quiet hours.'],
      facts: [
        ['Since', 'Thursday, 14:10'],
        ['Why', 'Disconnected in WhatsApp Business on the phone.'],
        ['For your customers', 'New messages still reach the phone with +44 207 946 0011, but not this inbox.'],
        ['What to do', 'Reconnect it. You need the phone with +44 207 946 0011 for it.'],
      ],
      button: { label: 'Reconnect', url: 'https://app.test/numbers?fix=n1' },
      link: { label: 'Change my alerts', url: 'https://app.test/settings#alerts' },
    });
    expect(email({}, { isAlone: true }).lines[1]).toBe('One email for each time a number stops, also in quiet hours.');
  });

  it('does not ask to link a QR number again while that is switched off', () => {
    const Q = { ...M, provider: WhatsAppProvider.UNOFFICIAL };
    const mail = (isQrOn: boolean) => email({ cause: null, linkedCause: null }, { number: Q, isQrOn });
    expect([mail(true).button!.label, facts(mail(true))['What to do']]).toEqual(['Reconnect', 'Reconnect it. You need the phone with +44 207 946 0011 for it.']);
    expect([mail(false).button!.label, facts(mail(false))['What to do']]).toEqual([
      'Open Numbers',
      'Linking with a QR code is switched off right now. Answer its customers on the phone with +44 207 946 0011.',
    ]);
  });

  it('is late or in another time zone', () => {
    expect(email({}, { now: new Date('2026-07-24T08:00:00Z') }).subject).toBe('Bookings lost its connection on 23 July at 14:10');
    expect(email({}, { timeZone: null }).subject).toBe('Bookings lost its connection at 13:10 UTC');
    expect(facts(email({}, { timeZone: 'Pacific/Auckland' })).Since).toBe('Friday, 01:10');
  });

  it.each([
    [P, { cause: 'PERSONAL_APP' }, 'Bookings moved to the personal WhatsApp app', 'See what to do', 'New messages arrive there'],
    [P, { cause: 'NUMBER_CHANGED' }, 'The phone for Bookings now uses another number', 'See what to do', 'old number may not reach'],
    [M, { cause: 'ACCESS', linkedCause: 'BLOCKED' }, 'WhatsApp has blocked sending from Bookings', 'See what to do', 'can’t send from it. New'],
    [M, { cause: 'ACCESS', linkedCause: 'BLOCKED', until: new Date('2026-07-30T12:00:00Z') }, 'WhatsApp has blocked sending from Bookings', 'See what to do', 'can’t send until 30 July.'],
    [P, { cause: 'ACCESS' }, 'You can’t answer from Bookings since 14:10', 'Renew access', 'may still arrive'],
    [M, { cause: 'ACCESS' }, 'You can’t answer from Bookings since 14:10', 'Renew access', 'may still arrive'],
    [M, { cause: 'META' }, 'Bookings lost its connection at 14:10', 'Reconnect', 'New messages do not arrive here.'],
    [D, { cause: 'META', linkedCause: 'TEST' }, 'Bookings is not receiving', 'Open Numbers', 'may be missing here'],
    [P, { cause: 'META', linkedCause: 'TEST' }, 'Bookings is not receiving', 'Reconnect', 'may be missing here'],
  ])('fits the kind of number and the cause (%#)', (number, outage, subject, label, meaning) => {
    const mail = email(outage, { number });
    expect([mail.subject, mail.button!.label]).toEqual([subject, label]);
    expect(facts(mail)['For your customers']).toContain(meaning);
    // Nobody who reads this has looked there yet.
    expect(facts(mail)['What to do'].startsWith('Look on the phone with +44 207 946 0011 first, so nobody waits.')).toBe(
      number.onPhoneApp && 'linkedCause' in outage && outage.linkedCause === 'TEST',
    );
    if (!number.onPhoneApp) expect(JSON.stringify(mail)).not.toMatch(/the phone with|Business on the phone/);
  });
});

it('tells numbers of the same name apart, and keeps names out of the header', () => {
  const [one, two] = [{ id: '1', displayName: 'Bookings Berlin', displayPhone: '+1 555 0001' }, { id: '2', displayName: 'bookings berlin 2', displayPhone: '+1 555 0002' }];
  expect(clearName(one, [one, two])).toBe('Bookings Berlin ··0001');
  expect(clearName(one, [one])).toBe('Bookings Berlin');
  expect(clearName({ ...one, displayName: 'A\r\nBcc: x@y.test' }, [])).toBe('A Bcc: x@y.test');
});
