import type { Env } from 'src/config/env.schema';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';

const base: Partial<Env> = {
  NODE_ENV: 'production',
  APP_URL: 'https://api.unibox.test/',
  THREESIXTY_API_BASE: 'https://waba.test',
  THREESIXTY_HUB_BASE: 'https://hub.test',
  THREESIXTY_ONBOARDING_ENABLED: true,
  THREESIXTY_PARTNER_ID: 'p',
  THREESIXTY_PARTNER_USERNAME: 'u',
  THREESIXTY_PARTNER_PASSWORD: 'pw',
};

function makeService(values: Partial<Env>) {
  const numbers = { create: jest.fn().mockResolvedValue({ id: 'n1' }) };
  const config = { get: (key: keyof Env) => ({ ...base, ...values })[key] ?? '' };
  return new ThreeSixtyDialogOnboardingService(config as never, numbers as never);
}

describe('ThreeSixtyDialogOnboardingService webhook registration', () => {
  afterEach(() => jest.restoreAllMocks());

  it('registers the documented URL with our secret header', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ access_token: 't', api_key: 'k' })));
    await makeService({ THREESIXTY_WEBHOOK_SECRET: 'current,previous' }).connect({
      organizationId: 'org1',
      channelId: 'ch1',
    });
    const call = fetchSpy.mock.calls.find(([url]) => url === 'https://waba.test/v1/configs/webhook');
    expect(JSON.parse(call![1]!.body as string)).toEqual({
      url: 'https://api.unibox.test/webhooks/whatsapp',
      headers: { 'X-Unibox-Webhook-Secret': 'current' },
    });
  });

  it('refuses to connect in production without the secret, before calling 360dialog', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await expect(
      makeService({}).connect({ organizationId: 'org1', channelId: 'ch1' }),
    ).rejects.toThrow(/THREESIXTY_WEBHOOK_SECRET/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
