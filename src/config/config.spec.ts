import type { ConfigService } from '@nestjs/config';
import { ConfigController } from './config.controller';
import { envSchema, type Env } from './env.schema';

const required = {
  DATABASE_URL: 'postgresql://x',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  META_WEBHOOK_VERIFY_TOKEN: 'v',
};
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

  it('does not offer the QR stub in production', () => {
    const env = { NODE_ENV: 'production', UNOFFICIAL_ENABLED: 'true', UNOFFICIAL_GATEWAY_STUB: 'true' };
    expect(publicConfig(env).unofficial.enabled).toBe(false);
  });
});
