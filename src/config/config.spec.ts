import type { ConfigService } from '@nestjs/config';
import { ConfigController } from './config.controller';
import { envSchema, type Env } from './env.schema';

const required = {
  DATABASE_URL: 'postgresql://x',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  META_WEBHOOK_VERIFY_TOKEN: 'v',
};
const FRONTEND_URL = 'https://app.example.com';
const publicConfig = (raw: Record<string, string>) => {
  const env = envSchema.parse({ ...required, ...raw });
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  return new ConfigController(config).getPublicConfig();
};

describe('environment', () => {
  it('rejects short webhook secrets, including inside a rotation list', () => {
    const ok = 'x'.repeat(16);
    for (const key of ['THREESIXTY_WEBHOOK_SECRET', 'UNOFFICIAL_GATEWAY_WEBHOOK_SECRET']) {
      const valid = (v: string) => envSchema.safeParse({ ...required, [key]: v }).success;
      expect([valid(''), valid(ok), valid(`${ok},${ok}`)]).toEqual([true, true, true]);
      expect([valid('short'), valid(`${ok},short`)]).toEqual([false, false]);
    }
  });

  it('keeps QR numbers off unless UNOFFICIAL_ENABLED is true', () => {
    const gateway = { UNOFFICIAL_GATEWAY_URL: 'http://gw/api', UNOFFICIAL_GATEWAY_STUB: 'true' };
    expect(publicConfig(gateway).unofficial.enabled).toBe(false);
    expect(publicConfig({ ...gateway, UNOFFICIAL_ENABLED: 'true' }).unofficial.enabled).toBe(true);
    expect(publicConfig({ UNOFFICIAL_ENABLED: 'true' }).unofficial.enabled).toBe(false);
  });

  it('offers the form for Meta details unless it is switched off', () => {
    expect(publicConfig({}).metaDetails.enabled).toBe(true);
    expect(publicConfig({ META_DETAILS_ENABLED: 'false' }).metaDetails.enabled).toBe(false);
  });

  it('says nothing to customers by itself unless that is switched on', () => {
    expect(publicConfig({}).autoMessages.enabled).toBe(false);
    expect(publicConfig({ AUTO_MESSAGES_ENABLED: 'true' }).autoMessages.enabled).toBe(true);
  });

  it('sends no emails about numbers unless they are switched on and there is a mail server', () => {
    const production = { NODE_ENV: 'production', TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), TRUST_PROXY: '0', FRONTEND_URL, ALERT_EMAILS_ENABLED: 'true' };
    const smtp = { SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'ingeniousTrio <no-reply@example.com>' };
    expect(publicConfig(smtp).alertEmails.enabled).toBe(false);
    expect(publicConfig(production).alertEmails.enabled).toBe(false);
    expect(publicConfig({ ...production, ...smtp }).alertEmails.enabled).toBe(true);
  });

  it('keeps sign-up closed unless it is switched on, and offers early access only with an address', () => {
    expect(publicConfig({}).publicSignup).toEqual({ enabled: false, earlyAccessUrl: 'https://new.ingenioustrio.com/#early' });
    expect(publicConfig({ PUBLIC_SIGNUP_ENABLED: 'true' }).publicSignup.enabled).toBe(true);
    expect(publicConfig({ EARLY_ACCESS_URL: '' }).publicSignup.earlyAccessUrl).toBeNull();
    expect(() => publicConfig({ EARLY_ACCESS_URL: 'javascript:alert(1)' })).toThrow('web address');
  });

  it('keeps approved messages off unless they are switched on', () => {
    expect(publicConfig({}).approvedMessages.enabled).toBe(false);
    expect(publicConfig({ APPROVED_MESSAGES_ENABLED: 'true' }).approvedMessages.enabled).toBe(true);
  });

  it('keeps answering one message and reacting off unless they are switched on', () => {
    expect(publicConfig({}).replyTools.enabled).toBe(false);
    expect(publicConfig({ REPLY_TOOLS_ENABLED: 'true' }).replyTools.enabled).toBe(true);
  });

  it('keeps customers who hide their number off unless they are switched on', () => {
    expect(publicConfig({}).hiddenNumbers.enabled).toBe(false);
    expect(publicConfig({ HIDDEN_NUMBERS_ENABLED: 'true' }).hiddenNumbers.enabled).toBe(true);
  });

  it('starts in production only with safe secrets and a stated number of proxies', () => {
    const key = 'ab'.repeat(32);
    const problems = (raw: Record<string, string>) => {
      const env = { ...required, NODE_ENV: 'production', TOKEN_ENCRYPTION_KEY: key, TRUST_PROXY: '0', FRONTEND_URL, ...raw };
      const parsed = envSchema.safeParse(env);
      return parsed.success ? [] : parsed.error.issues.map((i) => i.path[0]);
    };
    expect(problems({})).toEqual([]);
    expect(problems({ TOKEN_ENCRYPTION_KEY: '' })).toEqual(['TOKEN_ENCRYPTION_KEY']);
    expect(problems({ JWT_ACCESS_SECRET: `dev_access_secret_change_me${'x'.repeat(20)}` })).toEqual(['JWT_ACCESS_SECRET']);
    expect(problems({ JWT_ACCESS_SECRET: 'x'.repeat(20) })).toEqual(['JWT_ACCESS_SECRET']);
    expect(problems({ JWT_ACCESS_SECRET: required.JWT_REFRESH_SECRET })).toEqual(['JWT_REFRESH_SECRET']);
    expect(problems({ TRUST_PROXY: '' })).toEqual(['TRUST_PROXY']);
    expect(problems({ TRUST_PROXY: 'true' })).toEqual(['TRUST_PROXY']);
    for (const url of ['', 'http://app.example.com', 'https://localhost:3000', 'https://127.0.0.1']) {
      expect(problems({ FRONTEND_URL: url })).toEqual(['FRONTEND_URL']);
    }
    const relaxed = {
      FRONTEND_URL: 'http://localhost:3000',
      TRUST_PROXY: '', NODE_ENV: 'development', TOKEN_ENCRYPTION_KEY: '', JWT_ACCESS_SECRET: 'dev_access_secret_change_me' };
    expect(problems(relaxed)).toEqual([]);
  });

  it('offers password reset only where the mail arrives, or in the log during development', () => {
    const production = { FRONTEND_URL, NODE_ENV: 'production', TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), TRUST_PROXY: '1' };
    const mail = { SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'ingeniousTrio <no-reply@example.com>' };
    expect(publicConfig({}).passwordReset.enabled).toBe(true);
    expect(publicConfig(production).passwordReset.enabled).toBe(false);
    expect(publicConfig({ ...production, ...mail }).passwordReset.enabled).toBe(true);
    expect(() => publicConfig({ ...production, SMTP_HOST: 'smtp.example.com' })).toThrow('MAIL_FROM');
  });

  it('leaves the slash at the end of the web address out of links', () => {
    expect(envSchema.parse({ ...required, FRONTEND_URL: `${FRONTEND_URL}/` }).FRONTEND_URL).toBe(FRONTEND_URL);
  });

  it('accepts one or more encryption keys of the right length', () => {
    const valid = (v: string) => envSchema.safeParse({ ...required, TOKEN_ENCRYPTION_KEY: v }).success;
    const key = 'ab'.repeat(32);
    expect([valid(''), valid(key), valid(`${key}, ${key}`)]).toEqual([true, true, true]);
    expect([valid('short'), valid(`${key},short`), valid('z'.repeat(64))]).toEqual([false, false, false]);
  });

  it('does not offer the QR stub in production', () => {
    const env = { FRONTEND_URL, TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), TRUST_PROXY: '1', NODE_ENV: 'production', UNOFFICIAL_ENABLED: 'true', UNOFFICIAL_GATEWAY_STUB: 'true' };
    expect(publicConfig(env).unofficial.enabled).toBe(false);
  });
});
