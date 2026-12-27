import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import type { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import type { WhatsAppNumbersService } from './whatsapp-numbers.service';

function configWith(values: Partial<Env>): ConfigService<Env, true> {
  return { get: (key: keyof Env) => values[key] ?? '' } as unknown as ConfigService<Env, true>;
}

const enabled: Partial<Env> = {
  UNOFFICIAL_ENABLED: true,
  UNOFFICIAL_GATEWAY_URL: 'http://gw.internal:3000',
  UNOFFICIAL_GATEWAY_API_KEY: 'op-key',
};

function numbersMock() {
  return {
    create: jest.fn(),
    setConnected: jest.fn(),
    hasMissed: jest.fn().mockResolvedValue(false),
    replaceSession: jest.fn(),
    dropSession: jest.fn(),
    assertPhoneIsNew: jest.fn(),
    getEntity: jest.fn(),
  } as unknown as jest.Mocked<
    Pick<
      WhatsAppNumbersService,
      'create' | 'setConnected' | 'replaceSession' | 'dropSession' | 'assertPhoneIsNew' | 'getEntity'
    >
  >;
}

function makeService(values: Partial<Env>, numbers = numbersMock()) {
  const historySync = { syncInBackground: jest.fn().mockResolvedValue(undefined) };
  const svc = new UnofficialOnboardingService(
    configWith(values),
    numbers as unknown as WhatsAppNumbersService,
    historySync as unknown as UnofficialHistorySyncService,
  );
  return { svc, numbers, historySync };
}

const number = (over: Partial<WhatsAppNumber> = {}): WhatsAppNumber =>
  ({
    id: 'n1',
    organizationId: 'org1',
    provider: WhatsAppProvider.UNOFFICIAL,
    phoneNumberId: 'sess1',
    externalId: 'sess1',
    displayPhone: '+14155551234',
    isActive: true,
    isConnected: false,
    ...over,
  }) as WhatsAppNumber;

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status });

describe('UnofficialOnboardingService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('refuses when the gateway is not configured', async () => {
    const { svc } = makeService({ UNOFFICIAL_ENABLED: true });
    await expect(
      svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('connect creates and starts a gateway session, then persists an UNOFFICIAL number that is not connected yet', async () => {
    const numbers = numbersMock();
    numbers.create.mockResolvedValue({ id: 'n1' } as never);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', name: 'uw-x', status: 'initializing' })) // POST /sessions
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'initializing' })); // POST /sessions/sess1/start

    const { svc } = makeService(enabled, numbers);
    await svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'Personal', displayPhone: '+14155551234', engine: 'BAILEYS' });

    expect(fetchSpy.mock.calls[0][0]).toBe('http://gw.internal:3000/sessions');
    expect(fetchSpy.mock.calls[1][0]).toBe('http://gw.internal:3000/sessions/sess1/start');
    expect(numbers.create).toHaveBeenCalledWith('org1', {
      provider: WhatsAppProvider.UNOFFICIAL,
      externalId: 'sess1',
      phoneNumberId: 'sess1',
      wabaId: null,
      displayPhone: '+14155551234',
      displayName: 'Personal',
      accessToken: 'op-key',
      engine: 'BAILEYS',
      isConnected: false,
      riskAcceptedById: 'u1',
    });
  });

  it('returns the QR while qr_ready, without connecting', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'qr_ready' })) // GET /sessions/sess1
      .mockResolvedValueOnce(json({ qrCode: 'QR-PAYLOAD', status: 'qr_ready' })); // GET /sessions/sess1/qr

    const { svc } = makeService(enabled, numbers);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.status).toBe('qr_ready');
    expect(res.connected).toBe(false);
    expect(res.qrCode).toBe('QR-PAYLOAD');
    expect(numbers.setConnected).not.toHaveBeenCalled();
  });

  it('connects the number when the session reaches ready and the phone matches', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phone: '14155551234' }));

    const { svc } = makeService(enabled, numbers);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.connected).toBe(true);
    expect(numbers.setConnected).toHaveBeenCalledWith('org1', 'n1', true, expect.objectContaining({ kind: 'back' }));
  });

  it('unlinks another phone at once and forgets its session', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => json({ id: 'sess1', status: 'ready', phone: '19999999999' }));

    const { svc } = makeService(enabled, numbers);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res).toMatchObject({ connected: false, problem: 'WRONG_PHONE' });
    expect(numbers.setConnected).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls[1][0]).toBe('http://gw.internal:3000/sessions/sess1/logout');
    expect(numbers.dropSession).toHaveBeenCalledWith('org1', 'n1', 'sess1');
  });

  it('keeps saying "wrong phone" after the session was dropped', async () => {
    const { svc, numbers } = makeService(enabled);
    numbers.getEntity.mockResolvedValue(number({ externalId: null }));
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    expect((await svc.getConnectionStatus('org1', 'n1')).problem).toBe('WRONG_PHONE');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('waits when the gateway is ready but does not say which phone it is', async () => {
    const { svc, numbers } = makeService(enabled);
    numbers.getEntity.mockResolvedValue(number());
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ id: 'sess1', status: 'ready' }));
    const res = await svc.getConnectionStatus('org1', 'n1');
    expect(res).toMatchObject({ connected: false });
    expect(res.problem).toBeUndefined();
    await expect(svc.handleSessionStatus(number(), 'ready')).rejects.toThrow(/phone/);
    expect(numbers.setConnected).not.toHaveBeenCalled();
  });

  describe('isRightPhone', () => {
    const gatewaySays = (session: object, status = 200) =>
      jest.spyOn(globalThis, 'fetch').mockImplementation(async () => json(session, status));

    it('trusts a connected number without asking', async () => {
      const fetchSpy = gatewaySays({});
      expect(await makeService(enabled).svc.isRightPhone(number({ isConnected: true }))).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses messages of another phone, also those that arrive after it was unlinked', async () => {
      const { svc, numbers } = makeService(enabled);
      gatewaySays({ status: 'ready', phone: '19999999999' });
      expect(await svc.isRightPhone(number())).toBe(false);
      expect(numbers.dropSession).toHaveBeenCalledTimes(1);
      gatewaySays({ status: 'disconnected' });
      expect(await svc.isRightPhone(number())).toBe(false);
    });

    it('keeps the session id when unlinking failed, so it is tried again', async () => {
      const { svc, numbers } = makeService(enabled);
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(json({ status: 'ready', phone: '19999999999' }))
        .mockResolvedValueOnce(json({}, 500));
      expect(await svc.isRightPhone(number())).toBe(false);
      expect(numbers.dropSession).not.toHaveBeenCalled();
    });

    it('keeps late messages of a number that dropped or whose session is gone', async () => {
      const { svc } = makeService(enabled);
      gatewaySays({ status: 'disconnected' });
      expect(await svc.isRightPhone(number())).toBe(true);
      gatewaySays({}, 404);
      expect(await svc.isRightPhone(number())).toBe(true);
    });

    it('throws when it cannot tell, so the message is tried again and not lost', async () => {
      const { svc } = makeService(enabled);
      gatewaySays({}, 500);
      await expect(svc.isRightPhone(number())).rejects.toThrow();
      for (const status of ['ready', 'authenticating', 'initializing']) {
        gatewaySays({ status });
        await expect(svc.isRightPhone(number())).rejects.toThrow(/phone/);
      }
    });
  });

  it('does not create a number that could never receive messages', async () => {
    const { svc, numbers } = makeService({
      ...enabled,
      UNOFFICIAL_GATEWAY_INBOUND_URL: 'http://backend/webhooks/unofficial',
    });
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).endsWith('/webhooks') ? json({}, 500) : json({ id: 'sess1' }),
      );
    await expect(
      svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(numbers.create).not.toHaveBeenCalled();
  });

  it('rejects a non-unofficial number', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number({ provider: WhatsAppProvider.META }));
    const { svc } = makeService(enabled, numbers);
    await expect(svc.getConnectionStatus('org1', 'n1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requests a pairing code via the gateway', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ pairingCode: 'ABCD1234', status: 'qr_ready' }));

    const { svc } = makeService(enabled, numbers);
    const res = await svc.requestPairingCode('org1', 'n1', '14155551234');

    expect(fetchSpy.mock.calls[0][0]).toBe('http://gw.internal:3000/sessions/sess1/pairing-code');
    expect(res).toEqual({ pairingCode: 'ABCD1234', status: 'qr_ready' });
  });

  it('reads the linked phone from `phoneNumber` when the gateway does not send `phone`', async () => {
    const { svc, numbers } = makeService(enabled);
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phoneNumber: '19999999999' }));
    expect((await svc.getConnectionStatus('org1', 'n1')).connected).toBe(false);
  });

  it('registers the first webhook secret with the gateway', async () => {
    const { svc, numbers } = makeService({
      ...enabled,
      UNOFFICIAL_GATEWAY_INBOUND_URL: 'http://backend/webhooks/unofficial',
      UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: 'new-secret-0123456,old-secret-0123456',
    });
    numbers.create.mockResolvedValue({ id: 'n1' } as never);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => json({ id: 'sess1', status: 'initializing' }));
    await svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' });
    expect(JSON.parse(fetchSpy.mock.calls[2][1]!.body as string).secret).toBe('new-secret-0123456');
  });

  describe('production', () => {
    it('ignores the stub flag for connecting and pairing', async () => {
      const { svc, numbers } = makeService({
        UNOFFICIAL_ENABLED: true,
        UNOFFICIAL_GATEWAY_STUB: true,
        NODE_ENV: 'production',
      });
      numbers.getEntity.mockResolvedValue(number());
      await expect(
        svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(svc.requestPairingCode('org1', 'n1', '1')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('refuses to connect without a webhook secret', async () => {
      const { svc } = makeService({ ...enabled, NODE_ENV: 'production' });
      await expect(
        svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' }),
      ).rejects.toThrow(/UNOFFICIAL_GATEWAY_WEBHOOK_SECRET/);
    });
  });

  describe('handleSessionStatus', () => {
    const gatewaySays = (session: object) =>
      jest.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ id: 'sess1', ...session }));

    it('connects on ready and imports history once, even if the session flaps', async () => {
      jest.useFakeTimers();
      try {
        const { svc, numbers, historySync } = makeService(enabled);
        numbers.getEntity.mockResolvedValue(number());
        gatewaySays({ status: 'ready', phone: '14155551234' });

        await svc.handleSessionStatus(number(), 'ready');
        await svc.handleSessionStatus(number(), 'ready');
        jest.runAllTimers();

        expect(numbers.setConnected).toHaveBeenCalledWith('org1', 'n1', true, expect.objectContaining({ kind: 'back' }));
        expect(historySync.syncInBackground).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not connect when a different phone was linked', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number());
      gatewaySays({ status: 'ready', phone: '19999999999' });
      await svc.handleSessionStatus(number(), 'ready');
      expect(numbers.setConnected).not.toHaveBeenCalled();
    });

    it('marks not connected when the session dropped, also when the gateway cannot be asked', async () => {
      const { svc, numbers } = makeService(enabled);
      gatewaySays({ status: 'disconnected' });
      await svc.handleSessionStatus(number({ isConnected: true }), 'disconnected');
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      await svc.handleSessionStatus(number({ isConnected: true }), 'failed');
      expect(numbers.setConnected.mock.calls).toEqual([
        ['org1', 'n1', false, expect.objectContaining({ kind: 'lost', cause: 'QR' })],
        ['org1', 'n1', false, expect.objectContaining({ kind: 'lost', cause: 'QR' })],
      ]);
    });

    it('ignores a late disconnect when the session is ready again', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number({ isConnected: true }));
      gatewaySays({ status: 'ready', phone: '14155551234' });
      await svc.handleSessionStatus(number({ isConnected: true }), 'disconnected');
      expect(numbers.setConnected).not.toHaveBeenCalled();
    });

    it('throws so the job retries when a ready session cannot be checked', async () => {
      const { svc, numbers } = makeService(enabled);
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      await expect(svc.handleSessionStatus(number(), 'ready')).rejects.toThrow(/unreachable/);
      expect(numbers.setConnected).not.toHaveBeenCalled();
    });
  });

  describe('reconnect', () => {
    /** A gateway holding one session; `calls` lists what was asked of it. */
    const gateway = (session: object | null) => {
      const calls: string[] = [];
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const path = String(url).replace('http://gw.internal:3000', '');
        calls.push(`${init?.method} ${path}`);
        if (init?.method === 'GET' && path === '/sessions/sess1') {
          return session ? json({ id: 'sess1', ...session }) : json({}, 404);
        }
        return json({ id: 'sess2', qrCode: 'QR', status: 'initializing' });
      });
      return calls;
    };
    const linked = (over: Partial<WhatsAppNumber> = {}) => {
      const made = makeService(enabled);
      made.numbers.getEntity.mockResolvedValue(number(over));
      return made;
    };

    it('starts a stopped session again and keeps the number', async () => {
      const { svc, numbers } = linked();
      const calls = gateway({ status: 'disconnected' });
      expect(await svc.reconnect('org1', 'n1')).toMatchObject({ connected: false });
      expect(calls).toContain('POST /sessions/sess1/start');
      expect(numbers.create).not.toHaveBeenCalled();
      expect(numbers.replaceSession).not.toHaveBeenCalled();
    });

    it('moves the number to a new session when the gateway has lost the old one', async () => {
      const { svc, numbers } = linked();
      const calls = gateway(null);
      await svc.reconnect('org1', 'n1');
      expect(calls).toContain('POST /sessions/sess2/start');
      expect(numbers.replaceSession).toHaveBeenCalledWith('org1', 'n1', {
        sessionId: 'sess2',
        accessToken: 'op-key',
      });
    });

    it('shows the waiting QR code instead of starting twice', async () => {
      const { svc } = linked();
      const calls = gateway({ status: 'qr_ready' });
      expect((await svc.reconnect('org1', 'n1')).qrCode).toBe('QR');
      expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    });

    it('unlinks a wrong phone and starts over with a new session', async () => {
      const { svc, numbers } = linked();
      const calls = gateway({ status: 'ready', phone: '19999999999' });
      await svc.reconnect('org1', 'n1');
      expect(calls.filter((c) => c.startsWith('POST'))).toEqual([
        'POST /sessions/sess1/logout',
        'POST /sessions',
        'POST /sessions/sess2/start',
      ]);
      expect(numbers.replaceSession).toHaveBeenCalledTimes(1);
      expect(numbers.setConnected).not.toHaveBeenCalled();
    });

    it('never links the right phone to a session that was refused, even if unlinking failed', async () => {
      const { svc, numbers } = linked();
      const session = { status: 'ready', phone: '19999999999' };
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const path = String(url);
        if (path.endsWith('/logout')) return json({}, 500);
        if (init?.method === 'POST') return json({ id: 'sess2' });
        return json({ id: 'sess1', ...session });
      });
      await svc.getConnectionStatus('org1', 'n1');
      expect(numbers.dropSession).not.toHaveBeenCalled();

      session.status = 'qr_ready';
      expect((await svc.getConnectionStatus('org1', 'n1')).problem).toBe('WRONG_PHONE');
      await svc.reconnect('org1', 'n1');
      expect(numbers.replaceSession).toHaveBeenCalledTimes(1);

      session.status = 'ready';
      session.phone = '14155551234';
      await svc.handleSessionStatus(number(), 'ready');
      expect(numbers.setConnected).not.toHaveBeenCalled();
    });

    it('creates one session when two people press Reconnect together', async () => {
      const { svc, numbers } = linked();
      gateway(null);
      await Promise.all([svc.reconnect('org1', 'n1'), svc.reconnect('org1', 'n1')]);
      expect(numbers.replaceSession).toHaveBeenCalledTimes(1);
    });
  });

  describe('logoutBeforeDelete', () => {
    it('logs the session out and never fails the delete', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number());
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      await expect(svc.logoutBeforeDelete('org1', 'n1')).resolves.toBeUndefined();
      expect(fetchSpy.mock.calls[0][0]).toBe('http://gw.internal:3000/sessions/sess1/logout');
    });

    it('does not call the gateway for other providers', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number({ provider: WhatsAppProvider.META }));
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      await svc.logoutBeforeDelete('org1', 'n1');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('while QR numbers are off (the default)', () => {
    const off: Partial<Env> = { ...enabled, UNOFFICIAL_ENABLED: false, UNOFFICIAL_GATEWAY_STUB: false };

    it('refuses connect, status and pairing, even with the gateway or stub configured', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      for (const values of [off, { ...off, UNOFFICIAL_GATEWAY_STUB: true }]) {
        const { svc, numbers } = makeService(values);
        numbers.getEntity.mockResolvedValue(number());
        await expect(
          svc.connect({ organizationId: 'org1', riskAcceptedById: 'u1', displayName: 'P', displayPhone: '+1' }),
        ).rejects.toThrow(/turned off/);
        await expect(svc.getConnectionStatus('org1', 'n1')).rejects.toThrow(/turned off/);
        await expect(svc.requestPairingCode('org1', 'n1', '1')).rejects.toThrow(/turned off/);
        await svc.handleSessionStatus(number(), 'ready');
        expect(numbers.setConnected).not.toHaveBeenCalled();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('still disconnects and logs out before delete', async () => {
      const { svc, numbers } = makeService(off);
      numbers.getEntity.mockResolvedValue(number({ isConnected: true }));
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => json({ id: 'sess1', status: 'disconnected' }));
      await svc.disconnect('org1', 'n1');
      await svc.logoutBeforeDelete('org1', 'n1');
      expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
        'http://gw.internal:3000/sessions/sess1/logout',
        'http://gw.internal:3000/sessions/sess1/logout',
      ]);
      expect(numbers.setConnected).toHaveBeenCalledWith('org1', 'n1', false, { kind: 'ended here' });
    });
  });
});
