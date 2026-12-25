import { Logger } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import { MailService } from './mail.service';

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
