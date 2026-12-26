import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { TemplateUnsupportedError, UnofficialProvider } from './unofficial.provider';
import type { SendTextRequest } from '../whatsapp.types';

function configWith(values: Partial<Env>): ConfigService<Env, true> {
  const all: Partial<Env> = { UNOFFICIAL_ENABLED: true, ...values };
  return { get: (key: keyof Env) => all[key] ?? '' } as unknown as ConfigService<Env, true>;
}

const baseReq: SendTextRequest = {
  provider: 'UNOFFICIAL',
  phoneNumberId: 'uw_session123',
  accessToken: 'session-key-abc',
  to: '14155551234',
  body: 'hello there',
};

describe('UnofficialProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('stub mode (no gateway URL)', () => {
    it('returns a stub message id without hitting the network', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      const provider = new UnofficialProvider(configWith({ UNOFFICIAL_GATEWAY_URL: '' }));

      const res = await provider.sendText(baseReq);

      expect(res.waMessageId).toMatch(/^wamid\.unofficial\.stub\./);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it('fails instead of faking the send in production when no gateway is configured', async () => {
    const provider = new UnofficialProvider(configWith({ NODE_ENV: 'production' }));
    await expect(provider.sendText(baseReq)).rejects.toThrow(/UNOFFICIAL_GATEWAY_URL is not configured/);
  });

  it('refuses every send while QR numbers are off, with or without a gateway', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    for (const UNOFFICIAL_GATEWAY_URL of ['', 'http://gw.internal:3000']) {
      const provider = new UnofficialProvider(
        configWith({ UNOFFICIAL_ENABLED: false, UNOFFICIAL_GATEWAY_URL }),
      );
      await expect(provider.sendText(baseReq)).rejects.toThrow(/turned off/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('live mode', () => {
    const provider = () =>
      new UnofficialProvider(configWith({ UNOFFICIAL_GATEWAY_URL: 'http://gw.internal:3000/' }));

    it('POSTs to the session send-text route with the chatId, text and X-API-Key, mapping messageId to waMessageId', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ messageId: 'true_14155551234@c.us_3EB0', timestamp: 1 }), {
          status: 201,
        }),
      );

      const res = await provider().sendText(baseReq);

      expect(res.waMessageId).toBe('true_14155551234@c.us_3EB0');
      const [url, init] = fetchSpy.mock.calls[0];
      // trailing slash on the base URL is trimmed
      expect(url).toBe('http://gw.internal:3000/sessions/uw_session123/messages/send-text');
      expect((init!.headers as Record<string, string>)['X-API-Key']).toBe('session-key-abc');
      expect(JSON.parse(init!.body as string)).toEqual({
        chatId: '14155551234@c.us',
        text: 'hello there',
      });
    });

    it('strips a leading + from the recipient when building the chatId', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ messageId: 'id1' }), { status: 201 }),
      );

      await provider().sendText({ ...baseReq, to: '+14155551234' });

      expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string).chatId).toBe('14155551234@c.us');
    });

    it('throws when the number has no connected session (empty phoneNumberId)', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      await expect(provider().sendText({ ...baseReq, phoneNumberId: '' })).rejects.toThrow(
        /no connected gateway session/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws on a non-2xx gateway response', async () => {
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('not registered', { status: 400 }));
      await expect(provider().sendText(baseReq)).rejects.toThrow(/Unofficial send failed: status 400/);
    });

    it('throws on a 2xx with no messageId (never marks a row sent without an id)', async () => {
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ timestamp: 1 }), { status: 201 }));
      await expect(provider().sendText(baseReq)).rejects.toThrow(/no messageId/);
    });

    it.each([
      ['a timeout', new Error('aborted'), false],
      ['a dropped connection', Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }), false],
      ['a gateway that is down', Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }), true],
    ])('allows another try after %s only if nothing was sent', async (_name, error, canRetry) => {
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(error);
      await expect(provider().sendText(baseReq)).rejects.toMatchObject({ canRetry });
    });

    it.each([
      [400, true],
      [429, true],
      [500, false],
      [504, false],
    ])('after a %s answer, canRetry is %s', async (status, canRetry) => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('x', { status }));
      await expect(provider().sendText(baseReq)).rejects.toMatchObject({ canRetry });
    });

    it('sends a file with its name and caption, and voice without a caption', async () => {
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response(JSON.stringify({ messageId: 'id1' })));
      const file = { ...baseReq, data: Buffer.from('abc'), caption: 'Menu', fileName: 'menu.pdf' };
      await provider().sendMedia({ ...file, kind: 'document', mimeType: 'application/pdf' });
      await provider().sendMedia({ ...file, kind: 'audio', mimeType: 'audio/ogg' });
      expect(fetchSpy.mock.calls.map((c) => String(c[0]).split('/').pop())).toEqual([
        'send-document',
        'send-audio',
      ]);
      expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string)).toEqual({
        chatId: '14155551234@c.us',
        base64: 'YWJj',
        mimetype: 'application/pdf',
        filename: 'menu.pdf',
        caption: 'Menu',
      });
      expect(JSON.parse(fetchSpy.mock.calls[1][1]!.body as string).caption).toBeUndefined();
    });
  });

  it('rejects template sends with a typed error', () => {
    const provider = new UnofficialProvider(configWith({ UNOFFICIAL_GATEWAY_URL: '' }));
    expect(() => provider.sendTemplate()).toThrow(TemplateUnsupportedError);
  });
});
