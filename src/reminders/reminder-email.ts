import { APP_NAME } from 'src/common/brand';
import { clockOf } from 'src/common/clock';
import type { Mail } from 'src/mail/mail.service';
import { changeAlerts } from 'src/whatsapp-numbers/number-email';

/** One chat, for whoever asked to come back to it and is away. It does not say whose chat it is. */
export function reminderEmail(params: {
  to: string;
  /** Of the number, clear next to others of the same name. */
  name: string;
  conversationId: string;
  at: Date;
  setAt: Date;
  timeZone: string | null;
  frontendUrl: string;
  now?: Date;
}): Mail {
  const { to, name, conversationId, at, setAt, timeZone, frontendUrl, now = new Date() } = params;
  const { moment } = clockOf(timeZone);
  const title = `Your reminder: a chat on ${name}`;
  return {
    to,
    subject: title,
    title,
    lines: [
      'You asked to come back to this chat.',
      `We email a reminder only when you are not in ${APP_NAME} at that time. We leave out the customer’s name, because more people may read this mailbox.`,
    ],
    facts: [
      ['Back since', moment(at, now)],
      ['You asked for it', moment(setAt, now)],
    ],
    button: { label: 'Open the chat', url: `${frontendUrl}/inbox?chat=${encodeURIComponent(conversationId)}` },
    link: changeAlerts(frontendUrl),
  };
}
