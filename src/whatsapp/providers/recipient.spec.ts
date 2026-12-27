import type { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import type { AddressNow } from '../whatsapp.types';
import { MetaCloudProvider } from './meta-cloud.provider';
import { ThreeSixtyDialogProvider } from './threesixty-dialog.provider';

const config = {
  get: (key: keyof Env) => ({ NODE_ENV: 'production', META_GRAPH_API_URL: 'https://graph.test/v1', THREESIXTY_API_BASE: 'https://dialog.test' } as Partial<Env>)[key] ?? '',
} as unknown as ConfigService<Env, true>;

/** Who each kind of message is addressed to. */
async function addressed(via: 'META' | 'THREESIXTYDIALOG', to: AddressNow): Promise<unknown[]> {
  const spy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ id: 'file', messages: [{ id: 'wamid.1' }] })));
  const provider = via === 'META' ? new MetaCloudProvider(config) : new ThreeSixtyDialogProvider(config);
  const route = { provider: via, phoneNumberId: 'p1', accessToken: 't', to } as const;
  await provider.sendText({ ...route, body: 'Hi' });
  await provider.sendText({ ...route, body: 'Hi', replyTo: 'wamid.0' });
  await provider.sendMedia({ ...route, kind: 'image', data: Buffer.from('x'), mimeType: 'image/png' });
  await provider.sendReaction({ ...route, messageId: 'wamid.0', emoji: '👍' });
  if (via === 'META') {
    await provider.sendNumberRequest({ ...route, body: 'Your number?' });
    for (const isAdvertising of [false, true]) await provider.sendTemplate({ ...route, name: 'm', language: 'en', values: [], isAdvertising });
  }
  return spy.mock.calls.flatMap(([, init]) => (typeof init!.body === 'string' ? [JSON.parse(init!.body)] : [])).map(({ to, recipient }) => to ?? { recipient });
}

describe('the number a message goes to', () => {
  afterEach(() => jest.restoreAllMocks());

  it('has a plus for Meta in every kind of message, and only one', async () => {
    expect(await addressed('META', '14155551234')).toEqual(Array(7).fill('+14155551234'));
    expect(await addressed('META', '+14155551234').then((all) => all.slice(-7))).toEqual(Array(7).fill('+14155551234'));
    expect(await addressed('META', async () => '14155551234').then((all) => all.slice(-7))).toEqual(Array(7).fill('+14155551234'));
  });

  it("is never made of WhatsApp's id, or of anything else that is not a number", async () => {
    expect(await addressed('META', { userId: '14155551234' })).toEqual(Array(7).fill({ recipient: '14155551234' }));
    jest.restoreAllMocks();
    expect(await addressed('META', '12036304-1500@g.us')).toEqual(Array(7).fill('12036304-1500@g.us'));
  });

  it('stays without one for 360dialog, whose documentation does not name it', async () => {
    expect(await addressed('THREESIXTYDIALOG', '14155551234')).toEqual(Array(4).fill('14155551234'));
  });
});
