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
    configWith({ NODE_ENV: 'development', ...values }),
    stubProvider('META') as MetaCloudProvider,
    stubProvider('THREESIXTYDIALOG') as ThreeSixtyDialogProvider,
    stubProvider('UNOFFICIAL') as UnofficialProvider,
  );
}

const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const body = '{"object":"whatsapp_business_account"}';

describe('WhatsAppService.authenticateCloudWebhook (Meta and 360dialog)', () => {
  it('identifies Meta by its signature and rejects a wrong one', () => {
    const svc = makeService({ META_APP_SECRET: 'meta-secret' });
    expect(svc.authenticateCloudWebhook(body, { metaSignature: sign('meta-secret', body) })).toBe('META');
    expect(svc.authenticateCloudWebhook(body, { metaSignature: sign('bad', body) })).toBeNull();
    expect(svc.authenticateCloudWebhook('{}', { metaSignature: sign('meta-secret', body) })).toBeNull();
  });

  it('rejects a request without a signature once META_APP_SECRET is set, in every environment', () => {
    for (const NODE_ENV of ['development', 'test', 'production'] as const) {
      const svc = makeService({ NODE_ENV, META_APP_SECRET: 'meta-secret' });
      expect(svc.authenticateCloudWebhook(body, {})).toBeNull();
    }
  });

  it('identifies 360dialog by its shared secret, including both secrets during a rotation', () => {
    const svc = makeService({ META_APP_SECRET: 'meta-secret', THREESIXTY_WEBHOOK_SECRET: 'new , old' });
    expect(svc.authenticateCloudWebhook(body, { threeSixtySecret: 'new' })).toBe('THREESIXTYDIALOG');
    expect(svc.authenticateCloudWebhook(body, { threeSixtySecret: 'old' })).toBe('THREESIXTYDIALOG');
    expect(svc.authenticateCloudWebhook(body, { threeSixtySecret: 'new , old' })).toBeNull();
    expect(svc.authenticateCloudWebhook(body, { threeSixtySecret: '' })).toBeNull();
  });

  it('rejects unsigned requests when only the 360dialog secret is set', () => {
    const svc = makeService({ THREESIXTY_WEBHOOK_SECRET: 'd360' });
    expect(svc.authenticateCloudWebhook(body, {})).toBeNull();
    expect(svc.authenticateCloudWebhook(body, { metaSignature: sign('', body) })).toBeNull();
  });

  it('accepts unsigned requests only outside production and with no secret at all', () => {
    expect(makeService({}).authenticateCloudWebhook(body, {})).toBe('UNVERIFIED');
    const prod = makeService({ NODE_ENV: 'production' });
    expect(prod.authenticateCloudWebhook(body, {})).toBeNull();
    expect(prod.authenticateCloudWebhook(body, { metaSignature: sign('', body) })).toBeNull();
  });
});

describe('WhatsAppService.authenticateGatewayWebhook', () => {
  const on: Partial<Env> = { UNOFFICIAL_ENABLED: true };

  it('accepts either secret during a rotation and rejects others', () => {
    const svc = makeService({ ...on, UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'new , old' });
    expect(svc.authenticateGatewayWebhook(body, sign('new', body))).toBe('UNOFFICIAL');
    expect(svc.authenticateGatewayWebhook(body, sign('old', body))).toBe('UNOFFICIAL');
    expect(svc.authenticateGatewayWebhook(body, sign('other', body))).toBeNull();
    expect(svc.authenticateGatewayWebhook(body, undefined)).toBeNull();
  });

  it('accepts unsigned requests only outside production and with no secret', () => {
    expect(makeService(on).authenticateGatewayWebhook(body, undefined)).toBe('UNVERIFIED');
    const prod = makeService({ ...on, NODE_ENV: 'production' });
    expect(prod.authenticateGatewayWebhook(body, undefined)).toBeNull();
  });

  it('rejects everything, even correctly signed, while QR numbers are off', () => {
    const svc = makeService({ UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'gw' });
    expect(svc.authenticateGatewayWebhook(body, sign('gw', body))).toBeNull();
    expect(makeService({}).authenticateGatewayWebhook(body, undefined)).toBeNull();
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
  const unofficial = (svc as unknown as { providers: Record<string, { sendText: jest.Mock }> })
    .providers.UNOFFICIAL;
  expect(unofficial.sendText).toHaveBeenCalledWith(req);
});
