import { APP_NAME } from 'src/common/brand';
import { clockOf } from 'src/common/clock';
import type { Mail } from 'src/mail/mail.service';
import { changeAlerts } from 'src/whatsapp-numbers/number-email';

export interface WaitingAt {
  /** The number, clear next to others of the same name. */
  name: string;
  customers: number;
  /** The one who has waited longest. */
  since: Date;
}

const customers = (count: number): string => `${count} customer${count === 1 ? '' : 's'}`;

/** One email for all numbers of a person who is away. No names of customers, because more people may read it. */
export function waitingEmail(params: {
  to: string;
  /** Somebody may write to several numbers, so this is not the sum. */
  total: number;
  numbers: WaitingAt[];
  /** How long this person was away at least, in minutes. */
  away: number;
  timeZone: string | null;
  frontendUrl: string;
  now?: Date;
}): Mail {
  const { to, total, numbers, away, timeZone, frontendUrl, now = new Date() } = params;
  const { moment } = clockOf(timeZone);
  const title = `${customers(total)} ${total === 1 ? 'is' : 'are'} waiting for an answer`;
  return {
    to,
    subject: title,
    title,
    lines: [
      `You have not used ${APP_NAME} for ${away === 60 ? '1 hour' : `${away} minutes`} or more.`,
      'We leave out names and messages, because more people may read this mailbox. No more emails about waiting customers until you are back.',
    ],
    facts: [...numbers]
      .sort((a, b) => a.since.getTime() - b.since.getTime())
      .map((n) => [n.name, `${customers(n.customers)}, ${n.customers === 1 ? 'waiting' : 'the first'} since ${moment(n.since, now)}`]),
    button: { label: 'Open the inbox', url: `${frontendUrl}/inbox` },
    link: changeAlerts(frontendUrl),
  };
}
