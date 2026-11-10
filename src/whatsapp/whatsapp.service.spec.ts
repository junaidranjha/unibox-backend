import { createHmac } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { WhatsAppService } from './whatsapp.service';
import type { MetaCloudProvider } from './providers/meta-cloud.provider';
import type { ThreeSixtyDialogProvider } from './providers/threesixty-dialog.provider';
import type { UnofficialProvider } from './providers/unofficial.provider';

function configWith(values: Partial<Env>): ConfigService<Env, true> {
  return { get: (key: keyof Env) => values[key] ?? '' } as unknown as ConfigService<Env, true>;
}

const stubProvider = (name: string) => ({ name, sendText: jest.fn() }) as unknown;

function makeService(values: Partial<Env>): WhatsAppService {
  return new WhatsAppService(
    configWith(values),
    stubProvider('META') as MetaCloudProvider,
    stubProvider('THREESIXTYDIALOG') as ThreeSixtyDialogProvider,
    stubProvider('UNOFFICIAL') as UnofficialProvider,
  );
}

const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('WhatsAppService.verifyWebhookSignature', () => {
  const body = '{"object":"whatsapp_business_account"}';

  describe('unofficial gateway source (gateway signature header present)', () => {
    it('accepts a correctly signed gateway webhook', () => {
      const svc = makeService({ UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'gw-secret' });
      expect(svc.verifyWebhookSignature(body, undefined, sign('gw-secret', body))).toBe(true);
    });

    it('rejects a wrong signature', () => {
      const svc = makeService({ UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'gw-secret' });
      expect(svc.verifyWebhookSignature(body, undefined, sign('other-secret', body))).toBe(false);
    });

    it('rejects a gateway webhook when no gateway secret is configured (never accept-all)', () => {
      const svc = makeService({ UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: '' });
      expect(svc.verifyWebhookSignature(body, undefined, sign('anything', body))).toBe(false);
    });

    it('accepts either secret during a rotation window (comma-separated)', () => {
      const svc = makeService({ UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'old , new' });
      expect(svc.verifyWebhookSignature(body, undefined, sign('old', body))).toBe(true);
      expect(svc.verifyWebhookSignature(body, undefined, sign('new', body))).toBe(true);
    });
  });

  describe('existing Meta / 360dialog behavior is unchanged (no gateway header)', () => {
    it('validates Meta HMAC against META_APP_SECRET', () => {
      const svc = makeService({ META_APP_SECRET: 'meta-secret' });
      expect(svc.verifyWebhookSignature(body, sign('meta-secret', body))).toBe(true);
      expect(svc.verifyWebhookSignature(body, sign('bad', body))).toBe(false);
    });

    it('accepts a 360dialog forward (no Meta signature) when META_APP_SECRET is set', () => {
      const svc = makeService({ META_APP_SECRET: 'meta-secret' });
      expect(svc.verifyWebhookSignature(body, undefined)).toBe(true);
    });

    it('accepts all when META_APP_SECRET is unset (stub)', () => {
      const svc = makeService({});
      expect(svc.verifyWebhookSignature(body, undefined)).toBe(true);
    });
  });

  it('routes UNOFFICIAL sends to the unofficial provider', () => {
    const svc = makeService({});
    const req = {
      provider: 'UNOFFICIAL' as const,
      phoneNumberId: 'uw_1',
      accessToken: 'k',
      to: '1',
      body: 'hi',
    };
    void svc.sendText(req);
    // The UNOFFICIAL provider stub received the call.
    const unofficial = (svc as unknown as { providers: Record<string, { sendText: jest.Mock }> })
      .providers.UNOFFICIAL;
    expect(unofficial.sendText).toHaveBeenCalledWith(req);
  });
});
