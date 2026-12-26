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
    await expect(prod.sendText(req)).rejects.toThrow(/Meta send failed: status 401/);
  });
});

describe('MetaCloudProvider.findPhone', () => {
  afterEach(() => jest.restoreAllMocks());
  const phones = (ids: string[], after?: string) =>
    new Response(
      JSON.stringify({
        data: ids.map((id) => ({ id, display_phone_number: `+1 ${id}`, verified_name: `Shop ${id}` })),
        paging: after ? { next: 'https://graph.test/next', cursors: { after } } : { cursors: { after: 'end' } },
      }),
    );
  const find = (...answers: Response[]) => {
    const spy = jest.spyOn(globalThis, 'fetch');
    for (const answer of answers) spy.mockResolvedValueOnce(answer);
    return { spy, result: provider({ NODE_ENV: 'production' }).findPhone('77', '5', 'their-token') };
  };

  it('finds the number in the account, with the token it was given', async () => {
    const { spy, result } = find(phones(['1', '2'], 'c1'), phones(['5']));
    await expect(result).resolves.toEqual({ id: '5', displayPhone: '+1 5', verifiedName: 'Shop 5' });
    expect(String(spy.mock.calls[0][0])).toContain('https://graph.test/v1/77/phone_numbers?');
    expect(String(spy.mock.calls[1][0])).toContain('after=c1');
    expect(spy.mock.calls[0][1]!.headers).toEqual({ Authorization: 'Bearer their-token' });
  });

  it("refuses a number that is not in the token's account", async () => {
    await expect(find(phones(['1', '2'])).result).rejects.toMatchObject({ status: 400, message: /not in that/ });
  });

  it.each([400, 401, 403, 404])('refuses the token on %i', async (status) => {
    await expect(find(new Response('{}', { status })).result).rejects.toMatchObject({ status: 400 });
  });

  it.each([429, 500])('asks to try again on %i, instead of blaming the token', async (status) => {
    await expect(find(new Response('{}', { status })).result).rejects.toMatchObject({ status: 503 });
  });

  it('is skipped only in stub mode', async () => {
    const spy = jest.spyOn(globalThis, 'fetch');
    await expect(provider({ NODE_ENV: 'development' }).findPhone('77', '5', 't')).resolves.toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
