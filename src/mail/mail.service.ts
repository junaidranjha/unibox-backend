import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';
import type { Env } from 'src/config/env.schema';
import { APP_NAME } from 'src/common/brand';

export interface Mail {
  to: string;
  subject: string;
  /** Paragraphs of our own words. Never put in a name or text that somebody typed. */
  lines: string[];
  button?: { label: string; url: string };
}

const isProduction = (config: ConfigService<Env, true>): boolean => config.get('NODE_ENV', { infer: true }) === 'production';

/** Whether people get their mail. Outside production, mails that cannot be sent go to the log. */
export const mailWorks = (config: ConfigService<Env, true>): boolean =>
  !!config.get('SMTP_HOST', { infer: true }) || !isProduction(config);

@Injectable()
export class MailService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MailService.name);
  private readonly transport?: Transporter;
  readonly enabled: boolean;

  constructor(private readonly config: ConfigService<Env, true>) {
    this.enabled = mailWorks(config);
    const host = config.get('SMTP_HOST', { infer: true });
    if (!host) {
      if (!this.enabled) this.logger.warn('SMTP_HOST is empty, so "Forgot password?" is off');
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
      this.logger.error(`The mail server does not work, so nobody can reset a password: ${err.message}`);
    });
  }

  async send({ to, subject, lines, button }: Mail): Promise<void> {
    const text = [...lines.slice(0, 1), ...(button ? [button.url] : []), ...lines.slice(1)].join('\n\n');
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
      html: toHtml(lines, button),
    });
  }
}

const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Plain on purpose: inline styles and no images, so it looks right everywhere. */
function toHtml(lines: string[], button: Mail['button']): string {
  const [first, ...rest] = lines.map((l) => `<p style="margin:0 0 16px">${escape(l)}</p>`);
  const link =
    button &&
    `<p style="margin:0 0 16px"><a href="${escape(button.url)}" style="display:inline-block;padding:10px 20px;border-radius:999px;background:#0f7038;color:#ffffff;text-decoration:none;font-weight:600">${escape(button.label)}</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#6e6e73">If the button does not work, open this link:<br><a href="${escape(button.url)}" style="color:#6e6e73;word-break:break-all">${escape(button.url)}</a></p>`;
  return `<!doctype html><html lang="en"><body style="margin:0;padding:24px;font:15px/1.5 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#1d1d1f;background:#ffffff"><div style="max-width:480px">
<p style="margin:0 0 20px;font-weight:700">${APP_NAME}</p>
${[first, link, ...rest].filter(Boolean).join('\n')}
</div></body></html>`;
}
