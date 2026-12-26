import type { Env } from 'src/config/env.schema';
import { EmbeddedSignupService } from './embedded-signup.service';

const config: Partial<Env> = {
  EMBEDDED_SIGNUP_ENABLED: true,
  META_APP_ID: 'app',
  META_APP_SECRET: 'secret',
  META_GRAPH_API_URL: 'https://graph.test/v1',
};

describe('EmbeddedSignupService', () => {
  afterEach(() => jest.restoreAllMocks());

  const setup = () => {
    const steps: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      steps.push(String(url).includes('subscribed_apps') ? 'subscribe' : 'token');
      return new Response(JSON.stringify({ access_token: 'their-token' }));
    });
    const step = <T>(name: string, value: T) => jest.fn().mockImplementation(async () => (steps.push(name), value));
    const numbers = { assertNotConnected: step('is it new', undefined), create: step('save', { id: 'n1' }) };
    const whatsapp = { findMetaPhone: step('check', { id: '5', displayPhone: '+1 5', verifiedName: 'Shop' }) };
    const service = new EmbeddedSignupService(
      { get: (key: keyof Env) => config[key] } as never,
      numbers as never,
      whatsapp as never,
    );
    const connect = () => service.connect({ organizationId: 'org1', code: 'c', wabaId: '77', phoneNumberId: '5' });
    return { steps, numbers, whatsapp, connect };
  };

  it('receives messages only after the number is proven and free', async () => {
    const { steps, whatsapp, connect } = setup();
    await connect();
    expect(steps).toEqual(['token', 'check', 'is it new', 'subscribe', 'save']);
    expect(whatsapp.findMetaPhone).toHaveBeenCalledWith('77', '5', 'their-token');
  });

  it("does not subscribe to an account whose number is not the caller's", async () => {
    const { steps, whatsapp, connect } = setup();
    whatsapp.findMetaPhone.mockRejectedValue(new Error('not in that account'));
    await expect(connect()).rejects.toThrow('not in that account');
    expect(steps).toEqual(['token']);
  });

  it('does not subscribe when another workspace has the number', async () => {
    const { steps, numbers, connect } = setup();
    numbers.assertNotConnected.mockRejectedValue(new Error('already connected'));
    await expect(connect()).rejects.toThrow('already connected');
    expect(steps).toEqual(['token', 'check']);
  });
});
