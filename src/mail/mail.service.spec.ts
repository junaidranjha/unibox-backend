import { Logger } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import { certainlyNotSent, mailProblem, MailService } from './mail.service';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

const sendMail = jest.fn();
const verify = jest.fn();
const service = (env: Record<string, unknown>) => {
  jest.mocked(createTransport).mockReset().mockReturnValue({ sendMail, verify } as never);
  sendMail.mockReset();
  return new MailService({ get: (key: string) => env[key] } as never);
};
const mail = {
  to: 'a@example.com',
  subject: 'Hello',
  lines: ['First', 'Last <b>'],
  button: { label: 'Open', url: 'https://x.test/?a=1&b=2' },
};

it('sends text and safe HTML, only over TLS in production', async () => {
  await service({ NODE_ENV: 'production', SMTP_HOST: 'h', SMTP_PORT: 587, MAIL_FROM: 'me@x.test' }).send(mail);
  expect(jest.mocked(createTransport).mock.calls[0][0]).toMatchObject({ host: 'h', secure: false, requireTLS: true });
  const sent = sendMail.mock.calls[0][0];
  expect(sent).toMatchObject({ from: 'me@x.test', to: { address: 'a@example.com' }, subject: 'Hello' });
  expect(sent.text).toBe('First\n\nhttps://x.test/?a=1&b=2\n\nLast <b>');
  expect(sent.html).toContain('href="https://x.test/?a=1&amp;b=2"');
  expect(sent.html).toContain('Last &lt;b&gt;');
});

it('writes the mail to the log during development, and never in production', async () => {
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
  await service({ NODE_ENV: 'development', SMTP_HOST: '' }).send(mail);
  expect(log.mock.calls[0][0]).toContain('https://x.test/?a=1&b=2');
  log.mockClear();
  const production = service({ NODE_ENV: 'production', SMTP_HOST: '' });
  expect(production.enabled).toBe(false);
  await expect(production.send(mail)).rejects.toThrow('No mail server');
  expect(log).not.toHaveBeenCalled();
});

it('says at startup that the mail server does not work', async () => {
  const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  verify.mockRejectedValueOnce(new Error('Invalid login'));
  service({ NODE_ENV: 'production', SMTP_HOST: 'h', SMTP_PORT: 587 }).onApplicationBootstrap();
  await new Promise(process.nextTick);
  expect(error.mock.calls[0][0]).toContain('Invalid login');
  service({ NODE_ENV: 'development', SMTP_HOST: '' }).onApplicationBootstrap(); // nothing to check
});

it('keeps a phone number on one line, and only in the HTML', async () => {
  await service({ NODE_ENV: 'development', SMTP_HOST: 'h', SMTP_PORT: 25 }).send({ ...mail, lines: ['Bookings: +44 207 946 0011 or 2'], facts: [['What to do', 'Look on the phone with +1 555 010 1360 first.']] });
  const { text, html } = sendMail.mock.calls[0][0];
  expect(html).toContain('Bookings: +44&nbsp;207&nbsp;946&nbsp;0011 or 2');
  expect(html).toContain('phone with +1&nbsp;555&nbsp;010&nbsp;1360 first.');
  expect(text).toContain('Look on the phone with +1 555 010 1360 first.');
});

it('puts a small link below everything', async () => {
  await service({ NODE_ENV: 'development', SMTP_HOST: 'h', SMTP_PORT: 25 }).send({ ...mail, link: { label: 'Change my alerts', url: 'https://x.test/settings#alerts' } });
  const { text, html } = sendMail.mock.calls[0][0];
  expect(text).toMatch(/Last <b>\n\nChange my alerts: https:\/\/x\.test\/settings#alerts$/);
  expect(html.indexOf('>Change my alerts</a>')).toBeGreaterThan(html.indexOf('Last &lt;b&gt;'));
});

it('knows when an email certainly did not go out', () => {
  const problem = (more: object, message = 'Refused: 550 nobody@example.test') => Object.assign(new Error(message), more);
  for (const timeoutType of ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT']) {
    expect(certainlyNotSent(problem({ code: 'ETIMEDOUT', command: 'CONN', timeoutType }))).toBe(true);
  }
  expect(certainlyNotSent(problem({ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'SOCKET_TIMEOUT' }))).toBe(false);
  expect(certainlyNotSent(problem({ code: 'ECONNECTION', command: 'CONN' }))).toBe(false);
  expect(certainlyNotSent(problem({ code: 'EMESSAGE', command: 'DATA', responseCode: 550 }))).toBe(false);
  expect(mailProblem(problem({ responseCode: 550 }))).toBe('550');

  // Resend's own words.
  const quota = problem({ code: 'EMESSAGE', command: 'DATA', responseCode: 550 }, 'Message failed: 550 You have reached your daily email sending quota.');
  expect(certainlyNotSent(quota)).toBe(true);
  expect(mailProblem(quota)).toBe('550, our sending quota is used up');
});
