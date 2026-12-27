import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';
import type { Env } from 'src/config/env.schema';
import { APP_NAME } from 'src/common/brand';

export interface Mail {
  to: string;
  subject: string;
  /** A heading above everything else. */
  title?: string;
  /**
   * Paragraphs of our own words. A name that somebody typed may only go to people of the same workspace, or
   * strangers could send their text to anybody through us.
   */
  lines: string[];
  /** "Since: Thursday, 14:10", after the first paragraph. */
  facts?: [name: string, text: string][];
  button?: { label: string; url: string };
  /** Small, below everything. */
  link?: { label: string; url: string };
}

const isProduction = (config: ConfigService<Env, true>): boolean => config.get('NODE_ENV', { infer: true }) === 'production';

/** Whether people get their mail. Outside production, mails that cannot be sent go to the log. */
export const mailWorks = (config: ConfigService<Env, true>): boolean =>
  !!config.get('SMTP_HOST', { infer: true }) || !isProduction(config);

/** Emails about what happens in a workspace. They have a switch of their own, and need a mail server too. */
export const alertEmailsOn = (config: ConfigService<Env, true>): boolean =>
  config.get('ALERT_EMAILS_ENABLED', { infer: true }) && mailWorks(config);

/** What nodemailer adds to an error. */
export type MailError = Error & {
  code?: string;
  /** The step that failed. A line that breaks is always CONN, whatever was going on. */
  command?: string;
  syscall?: string;
  responseCode?: number;
  timeoutType?: string;
};

/** Resend says it with 550 and only after the whole email, as if something was wrong with that. It passes. */
const isQuotaUsedUp = ({ responseCode = 0, message }: MailError): boolean =>
  responseCode >= 400 && /sending quota/i.test(message);

/** The server took nothing: no connection, no login, our own address refused, "not now", or our quota is used up. */
export const certainlyNotSent = (err: MailError): boolean => {
  const { code = '', command = '', syscall, responseCode = 0, timeoutType = '' } = err;
  return (
    isQuotaUsedUp(err) ||
    syscall === 'connect' ||
    ['EDNS', 'EAUTH', 'ETLS'].includes(code) ||
    ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT'].includes(timeoutType) ||
    (responseCode >= 400 && responseCode < 500) ||
    (responseCode >= 500 && (code === 'EPROTOCOL' || ['EHLO', 'HELO', 'MAIL FROM'].includes(command)))
  );
};

/** For the log. The server's answer often repeats the address, so only its code is written down. */
export const mailProblem = (err: MailError): string =>
  `${err.responseCode ?? err.message}${isQuotaUsedUp(err) ? ', our sending quota is used up' : ''}`;

@Injectable()
export class MailService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MailService.name);
  private readonly transport?: Transporter;
  readonly enabled: boolean;

  constructor(private readonly config: ConfigService<Env, true>) {
    this.enabled = mailWorks(config);
    const host = config.get('SMTP_HOST', { infer: true });
    if (!host) {
      if (!this.enabled) this.logger.warn('SMTP_HOST is empty, so "Forgot password?" and emails about numbers are off');
      return;
    }
    const port = config.get('SMTP_PORT', { infer: true });
    const user = config.get('SMTP_USER', { infer: true });
    this.transport = createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: isProduction(config), // never send a reset link unencrypted
      auth: user ? { user, pass: config.get('SMTP_PASSWORD', { infer: true }) } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }

  /** Say so at once when the settings are wrong, not when the first person waits for a mail. */
  onApplicationBootstrap(): void {
    this.transport?.verify().catch((err: Error) => {
      this.logger.error(`The mail server does not work, so nobody gets an email, also not to reset a password: ${err.message}`);
    });
  }

  /** Whether the mail server lets us in now. Only then is an email that fails worth thinking about. */
  async isUp(): Promise<boolean> {
    if (!this.transport) return this.enabled;
    try {
      await this.transport.verify();
      return true;
    } catch (err) {
      this.logger.error(`The mail server does not work, so emails wait: ${(err as Error).message}`);
      return false;
    }
  }

  async send({ to, subject, title, lines, facts = [], button, link }: Mail): Promise<void> {
    const details = facts.map(([name, text]) => `${name}: ${text}`);
    const text = [...(title ? [title] : []), ...lines.slice(0, 1), ...details, ...(button ? [button.url] : []), ...lines.slice(1), ...(link ? [`${link.label}: ${link.url}`] : [])].join('\n\n');
    if (!this.transport) {
      // In production this text could be a working link, and logs are read by more people.
      if (!this.enabled) throw new Error('No mail server is configured');
      this.logger.log(`Mail to ${to}: ${subject}\n${text}`);
      return;
    }
    await this.transport.sendMail({
      from: this.config.get('MAIL_FROM', { infer: true }),
      to: { name: '', address: to },
      subject,
      text,
      html: toHtml({ title, lines, facts, button, link }),
      headers: { 'Auto-Submitted': 'auto-generated' }, // so that no "out of office" answers it
    });
  }
}

const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A phone number must not break over two lines. */
const inText = (text: string): string => escape(text).replace(/\+\d[\d ]*\d/g, (phone) => phone.replace(/ /g, '&nbsp;'));

/** Plain on purpose: inline styles and no images, so it looks right everywhere. */
function toHtml({ title, lines, facts = [], button, link }: Omit<Mail, 'to' | 'subject'>): string {
  const [first, ...rest] = lines.map((l) => `<p style="margin:0 0 16px">${inText(l)}</p>`);
  const heading = title && `<h1 style="margin:0 0 12px;font-size:20px;line-height:1.3">${inText(title)}</h1>`;
  const details = facts.map(
    ([name, text]) =>
      `<p style="margin:0 0 12px"><span style="font-size:13px;color:#6e6e73">${inText(name)}</span><br>${inText(text)}</p>`,
  );
  const action =
    button &&
    `<p style="margin:0 0 16px"><a href="${escape(button.url)}" style="display:inline-block;padding:10px 20px;border-radius:999px;background:#1c1206;color:#ffffff;text-decoration:none;font-weight:600">${escape(button.label)}</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#6e6e73">If the button does not work, open this link:<br><a href="${escape(button.url)}" style="color:#6e6e73;word-break:break-all">${escape(button.url)}</a></p>`;
  const small = link && `<p style="margin:0 0 16px;font-size:13px"><a href="${escape(link.url)}" style="color:#6e6e73">${escape(link.label)}</a></p>`;
  return `<!doctype html><html lang="en"><body style="margin:0;padding:24px;font:15px/1.5 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#1d1d1f;background:#ffffff"><div style="max-width:480px">
<p style="margin:0 0 20px;font-weight:700">${APP_NAME}</p>
${[heading, first, ...details, action, ...rest, small].filter(Boolean).join('\n')}
</div></body></html>`;
}
