import { Logger } from '@nestjs/common';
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

const channel = {
  id: 'ch1',
  client: { partner_payload: 'org1' },
  setup_info: { phone_number: '4420', phone_name: 'Shop' },
  waba_account: { external_id: '77' },
  meta_phone_number_id: '5',
};

function setup(values: Partial<Env> = { THREESIXTY_WEBHOOK_SECRET: 'current,previous' }, channels: object[] = [channel]) {
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () => new Response(JSON.stringify({ access_token: 't', api_key: 'k', partner_channels: channels })),
    );
  const numbers = {
    assertNotConnected: jest.fn().mockResolvedValue(undefined),
    assertPhoneIsNew: jest.fn().mockResolvedValue(undefined),
    create: jest.fn().mockResolvedValue({ id: 'n1' }),
  };
  const config = { get: (key: keyof Env) => ({ ...base, ...values })[key] ?? '' };
  const service = new ThreeSixtyDialogOnboardingService(config as never, numbers as never);
  return {
    numbers,
    fetchSpy,
    service,
    connect: () => service.connect({ organizationId: 'org1', channelId: 'ch1' }),
    madeKey: () => fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/api_keys')),
  };
}

describe('ThreeSixtyDialogOnboardingService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('registers the documented URL with our secret header', async () => {
    const { fetchSpy, connect } = setup();
    await connect();
    const call = fetchSpy.mock.calls.find(([url]) => url === 'https://waba.test/v1/configs/webhook');
    expect(JSON.parse(call![1]!.body as string)).toEqual({
      url: 'https://api.unibox.test/webhooks/whatsapp',
      headers: { 'X-Unibox-Webhook-Secret': 'current' },
    });
  });

  it('refuses to connect in production without the secret, before calling 360dialog', async () => {
    const { fetchSpy, connect } = setup({});
    await expect(connect()).rejects.toThrow(/THREESIXTY_WEBHOOK_SECRET/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('puts the workspace in the link, and connects a channel that carries it', async () => {
    const { service, numbers, connect } = setup();
    const link = new URL(service.getOnboardingUrl('org1', 'https://app.test/back'));
    expect(link.searchParams.get('partner')).toBe('org1');
    await connect();
    expect(numbers.create).toHaveBeenCalledWith('org1', {
      provider: 'THREESIXTYDIALOG', externalId: 'ch1', phoneNumberId: '5', wabaId: '77',
      displayPhone: '4420', displayName: 'Shop', accessToken: 'k',
    });
  });

  it.each([
    ['of another workspace', [{ ...channel, client: { partner_payload: 'org2' } }]],
    ['of a client without a workspace', [{ ...channel, client: {} }]],
    ['that 360dialog does not know', []],
    ['other than the one asked for', [{ ...channel, id: 'ch2' }]],
  ])('refuses a channel %s, without making a key for it', async (_what, channels) => {
    const { numbers, connect, madeKey } = setup(undefined, channels);
    await expect(connect()).rejects.toMatchObject({ status: 403 });
    expect(madeKey()).toBe(false);
    expect(numbers.create).not.toHaveBeenCalled();
  });

  it('refuses a channel without Meta ID, because its messages would never arrive', async () => {
    const { connect, madeKey } = setup(undefined, [{ ...channel, meta_phone_number_id: undefined }]);
    await expect(connect()).rejects.toMatchObject({ status: 400 });
    expect(madeKey()).toBe(false);
  });

  it('never logs what 360dialog wrote', async () => {
    const { fetchSpy, connect } = setup();
    const lines = [
      jest.spyOn(Logger.prototype, 'error').mockImplementation(),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(),
    ];
    const answer = fetchSpy.getMockImplementation()!;
    for (const path of ['/token', '/channels?', '/api_keys', '/webhook']) {
      fetchSpy.mockImplementation(async (url) =>
        String(url).includes(path) ? new Response('no access for 15550002001', { status: 403 }) : answer(url),
      );
      await connect().catch(() => undefined);
    }
    const logged = lines.flatMap((spy) => spy.mock.calls.map(([line]) => line));
    expect(logged).toHaveLength(4);
    for (const line of logged) expect(line).toMatch(/ failed: status 403, code -\/-$/);
  });
});
