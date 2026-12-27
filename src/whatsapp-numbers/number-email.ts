import { WhatsAppProvider, type NumberOutage, type WhatsAppNumber } from '@prisma/client';
import { APP_NAME } from 'src/common/brand';
import { clockOf } from 'src/common/clock';
import { formatPhone } from 'src/common/format-phone';
import type { Mail } from 'src/mail/mail.service';
import { Cause, causeOf, DOUBTED, isDoubted } from './number-outages';

type Loss = Pick<NumberOutage, 'cause' | 'linkedCause' | 'startedAt' | 'until'>;
type AboutNumber = Pick<WhatsAppNumber, 'id' | 'provider' | 'onPhoneApp' | 'displayPhone'>;

/** The words are those of the web app (number-problems.ts), for an owner or admin who may read them later. */
const WHY: Record<Cause, string> = {
  PHONE_APP: 'Disconnected in WhatsApp Business on the phone.',
  PHONE_UNUSED: 'WhatsApp ended the connection because the phone was not used for about two weeks.',
  LINK_UNUSED: 'WhatsApp ended the connection because it was not used for about a month.',
  NUMBER_CHANGED: 'WhatsApp Business on the phone now uses another number.',
  PERSONAL_APP: 'This number moved to the personal WhatsApp app.',
  REREGISTERED: 'WhatsApp Business was set up again on the phone, which ended the connection.',
  META: 'Meta ended the connection.',
  ACCESS: 'Meta no longer accepts our access.',
  QR: 'The link to WhatsApp on the phone ended.',
  BLOCKED: 'WhatsApp does not let this number send.',
  TEST: 'A test message did not arrive.',
  UNPROVEN: 'No message has arrived yet.',
};
/** Connecting it again would not help. */
const NEEDS_STEPS: Cause[] = [Cause.PERSONAL_APP, Cause.NUMBER_CHANGED, Cause.BLOCKED];

/**
 * The email about a number that stopped working. It says nothing about customers, because more people may
 * read this mailbox.
 */
export function lostNumberEmail(params: {
  number: AboutNumber;
  /** Clear next to others of the same name. */
  name: string;
  outage: Loss;
  /** When somebody pressed "two ticks", for a test that did not arrive. */
  testedAt?: Date;
  to: string;
  timeZone: string | null;
  /** Nobody else is in the workspace. */
  isAlone: boolean;
  /** Numbers can be linked with a QR code. */
  isQrOn: boolean;
  frontendUrl: string;
  now?: Date;
}): Mail {
  const { number, name, outage, to, timeZone, isAlone, isQrOn, frontendUrl, now = new Date() } = params;
  const cause = causeOf(outage);
  const isTyped = number.provider === WhatsAppProvider.META && !number.onPhoneApp;
  const hasPhone = number.onPhoneApp || number.provider === WhatsAppProvider.UNOFFICIAL;
  const phone = formatPhone(number.displayPhone);
  const thePhone = phone ? `the phone with ${phone}` : 'the phone';
  const { date, time, weekday, isToday, moment } = clockOf(timeZone);
  const since = params.testedAt ?? outage.startedAt;
  const at = moment(since, now);
  const { until } = outage;
  const untilWhen = until && (isToday(until, now) ? time(until) : date(until));

  const title = {
    [Cause.PERSONAL_APP as string]: `${name} moved to the personal WhatsApp app`,
    [Cause.NUMBER_CHANGED]: `The phone for ${name} now uses another number`,
    [Cause.ACCESS]: `You can’t answer from ${name} since ${at}`,
    [Cause.BLOCKED]: `WhatsApp has blocked sending from ${name}`,
    ...Object.fromEntries(DOUBTED.map((c) => [c, `${name} is not receiving`])),
  }[cause] ?? `${name} lost its connection ${isToday(since, now) ? `at ${at}` : `on ${at.replace(', ', ' at ')}`}`;

  const why = cause === Cause.META && !hasPhone ? 'Meta no longer sends its messages here.' : WHY[cause];

  const meaning = (): string => {
    if (isDoubted(cause)) return 'Customers’ messages may be missing here.';
    if (cause === Cause.BLOCKED) {
      return `You can’t send${untilWhen ? ` until ${untilWhen}` : ' from it'}. New messages may still arrive here.`;
    }
    if (cause === Cause.ACCESS) return 'You can’t send from it. New messages may still arrive here.';
    if (cause === Cause.NUMBER_CHANGED) return 'Customers who write to the old number may not reach you.';
    if (cause === Cause.PERSONAL_APP) return `New messages arrive there, on ${thePhone}, and not here.`;
    return hasPhone ? `New messages still reach ${thePhone}, but not this inbox.` : 'New messages do not arrive here.';
  };

  const [todo, label] = ((): [string, string] => {
    if (NEEDS_STEPS.includes(cause)) {
      return ['Open the steps. Connecting it again does not help here.', 'See what to do'];
    }
    if (cause === Cause.ACCESS) {
      return [isTyped ? 'Paste a new access token from Meta.' : 'Sign in with Meta again.', 'Renew access'];
    }
    if (number.provider === WhatsAppProvider.UNOFFICIAL && !isQrOn) {
      return [`Linking with a QR code is switched off right now. Answer its customers on ${thePhone}.`, 'Open Numbers'];
    }
    // Whoever reads this was away, so customers may wait there already.
    if (hasPhone && isDoubted(cause)) return [`Look on ${thePhone} first, so nobody waits. Then reconnect it.`, 'Reconnect'];
    if (hasPhone) return [`Reconnect it. You need ${thePhone} for it.`, 'Reconnect'];
    return isTyped ? ['Reconnect it with its details from Meta.', 'Reconnect'] : ['See how it is doing.', 'Open Numbers'];
  })();

  return {
    to,
    subject: title,
    title,
    lines: [
      phone ? `${name}: ${phone}` : name,
      `${isAlone ? '' : 'Sent to owners and admins. '}One email for each time a number stops, also in quiet hours.`,
    ],
    facts: [
      ['Since', `${weekday(since)}, ${time(since)}`],
      ['Why', why],
      ['For your customers', meaning()],
      ['What to do', todo],
    ],
    button: { label, url: `${frontendUrl}/numbers?fix=${encodeURIComponent(number.id)}` },
    link: changeAlerts(frontendUrl),
  };
}

/** Below every alert. */
export const changeAlerts = (frontendUrl: string): Mail['link'] => ({ label: 'Change my alerts', url: `${frontendUrl}/settings#alerts` });

/** Longer names are cut on a phone, so numbers whose names begin alike look the same there. */
const ALWAYS_READABLE = 12;
const startOf = (name: string): string => name.trim().toLowerCase().slice(0, ALWAYS_READABLE);

/** The number's name, with the end of its phone number when another one of the workspace begins alike. */
export function clearName(
  number: Pick<WhatsAppNumber, 'id' | 'displayName' | 'displayPhone'>,
  all: Pick<WhatsAppNumber, 'id' | 'displayName'>[],
): string {
  // Somebody typed it, and it goes into the subject.
  const name = number.displayName.replace(/\s+/g, ' ').trim().slice(0, 60) || APP_NAME;
  const hasTwin = all.some((n) => n.id !== number.id && startOf(n.displayName) === startOf(number.displayName));
  return hasTwin ? `${name} ··${number.displayPhone.replace(/\D/g, '').slice(-4)}` : name;
}
