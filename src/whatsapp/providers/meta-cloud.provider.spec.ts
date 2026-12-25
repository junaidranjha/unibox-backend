import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import type { SendTextRequest } from '../whatsapp.types';
import { MetaCloudProvider } from './meta-cloud.provider';

const provider = (values: Partial<Env>) =>
  new MetaCloudProvider({
    get: (key: keyof Env) => ({ META_GRAPH_API_URL: 'https://graph.test/v1', ...values })[key] ?? '',
  } as unknown as ConfigService<Env, true>);

const req: SendTextRequest = {
  provider: 'META',
  phoneNumberId: 'p1',
  accessToken: 'number-token',
  to: '14155551234',
  body: 'hi',
};

describe('MetaCloudProvider stub rule', () => {
  afterEach(() => jest.restoreAllMocks());

  it('fakes the send outside production when META_APP_SECRET is empty', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const res = await provider({ NODE_ENV: 'development' }).sendText(req);
    expect(res.waMessageId).toMatch(/^wamid\.stub\./);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends for real in production without META_APP_SECRET, and surfaces a refusal', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] })))
      .mockResolvedValueOnce(new Response('bad token', { status: 401 }));
    const prod = provider({ NODE_ENV: 'production' });

    await expect(prod.sendText(req)).resolves.toEqual({ waMessageId: 'wamid.1' });
    expect(fetchSpy.mock.calls[0][1]!.headers).toMatchObject({ Authorization: 'Bearer number-token' });
    await expect(prod.sendText(req)).rejects.toThrow(/Meta send failed \(401\)/);
  });
});
