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
    update: jest.fn(),
    getEntity: jest.fn(),
  } as unknown as jest.Mocked<Pick<WhatsAppNumbersService, 'create' | 'update' | 'getEntity'>>;
}

function makeService(values: Partial<Env>, numbers = numbersMock()) {
  const historySync = { syncInBackground: jest.fn() };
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
    isActive: false,
    ...over,
  }) as WhatsAppNumber;

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status });

describe('UnofficialOnboardingService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('refuses when the gateway is not configured', async () => {
    const { svc } = makeService({ UNOFFICIAL_ENABLED: true });
    await expect(
      svc.connect({ organizationId: 'org1', displayName: 'P', displayPhone: '+1' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('connect creates and starts a gateway session, then persists an inactive UNOFFICIAL number', async () => {
    const numbers = numbersMock();
    numbers.create.mockResolvedValue({ id: 'n1' } as never);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', name: 'uw-x', status: 'initializing' })) // POST /sessions
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'initializing' })); // POST /sessions/sess1/start

    const { svc } = makeService(enabled, numbers);
    await svc.connect({ organizationId: 'org1', displayName: 'Personal', displayPhone: '+14155551234', engine: 'BAILEYS' });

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
      isActive: false,
    });
  });

  it('returns the QR while qr_ready, without activating', async () => {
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
    expect(numbers.update).not.toHaveBeenCalled();
  });

  it('activates the number when the session reaches ready and the phone matches', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phone: '14155551234' }));

    const { svc } = makeService(enabled, numbers);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.connected).toBe(true);
    expect(numbers.update).toHaveBeenCalledWith('org1', 'n1', { isActive: true });
  });

  it('does NOT activate when the linked phone does not match displayPhone', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phone: '19999999999' }));

    const { svc } = makeService(enabled, numbers);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.connected).toBe(false);
    expect(numbers.update).not.toHaveBeenCalledWith('org1', 'n1', { isActive: true });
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
    await svc.connect({ organizationId: 'org1', displayName: 'P', displayPhone: '+1' });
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
        svc.connect({ organizationId: 'org1', displayName: 'P', displayPhone: '+1' }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(svc.requestPairingCode('org1', 'n1', '1')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('refuses to connect without a webhook secret', async () => {
      const { svc } = makeService({ ...enabled, NODE_ENV: 'production' });
      await expect(
        svc.connect({ organizationId: 'org1', displayName: 'P', displayPhone: '+1' }),
      ).rejects.toThrow(/UNOFFICIAL_GATEWAY_WEBHOOK_SECRET/);
    });
  });

  describe('handleSessionStatus', () => {
    const gatewaySays = (session: object) =>
      jest.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ id: 'sess1', ...session }));

    it('activates on ready and imports history once, even if the session flaps', async () => {
      jest.useFakeTimers();
      try {
        const { svc, numbers, historySync } = makeService(enabled);
        numbers.getEntity.mockResolvedValue(number());
        gatewaySays({ status: 'ready', phone: '14155551234' });

        await svc.handleSessionStatus(number(), 'ready');
        await svc.handleSessionStatus(number(), 'ready');
        jest.runAllTimers();

        expect(numbers.update).toHaveBeenCalledWith('org1', 'n1', { isActive: true });
        expect(historySync.syncInBackground).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not activate when a different phone was linked', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number());
      gatewaySays({ status: 'ready', phone: '19999999999' });
      await svc.handleSessionStatus(number(), 'ready');
      expect(numbers.update).not.toHaveBeenCalled();
    });

    it('deactivates when the session dropped, also when the gateway cannot be asked', async () => {
      const { svc, numbers } = makeService(enabled);
      gatewaySays({ status: 'disconnected' });
      await svc.handleSessionStatus(number({ isActive: true }), 'disconnected');
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      await svc.handleSessionStatus(number({ isActive: true }), 'failed');
      expect(numbers.update.mock.calls).toEqual([
        ['org1', 'n1', { isActive: false }],
        ['org1', 'n1', { isActive: false }],
      ]);
    });

    it('ignores a late disconnect when the session is ready again', async () => {
      const { svc, numbers } = makeService(enabled);
      numbers.getEntity.mockResolvedValue(number({ isActive: true }));
      gatewaySays({ status: 'ready', phone: '14155551234' });
      await svc.handleSessionStatus(number({ isActive: true }), 'disconnected');
      expect(numbers.update).not.toHaveBeenCalled();
    });

    it('throws so the job retries when a ready session cannot be checked', async () => {
      const { svc, numbers } = makeService(enabled);
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      await expect(svc.handleSessionStatus(number(), 'ready')).rejects.toThrow(/unreachable/);
      expect(numbers.update).not.toHaveBeenCalled();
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
          svc.connect({ organizationId: 'org1', displayName: 'P', displayPhone: '+1' }),
        ).rejects.toThrow(/turned off/);
        await expect(svc.getConnectionStatus('org1', 'n1')).rejects.toThrow(/turned off/);
        await expect(svc.requestPairingCode('org1', 'n1', '1')).rejects.toThrow(/turned off/);
        await svc.handleSessionStatus(number(), 'ready');
        expect(numbers.update).not.toHaveBeenCalled();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('still disconnects and logs out before delete', async () => {
      const { svc, numbers } = makeService(off);
      numbers.getEntity.mockResolvedValue(number({ isActive: true }));
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => json({ id: 'sess1', status: 'disconnected' }));
      await svc.disconnect('org1', 'n1');
      await svc.logoutBeforeDelete('org1', 'n1');
      expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
        'http://gw.internal:3000/sessions/sess1/logout',
        'http://gw.internal:3000/sessions/sess1/logout',
      ]);
      expect(numbers.update).toHaveBeenCalledWith('org1', 'n1', { isActive: false });
    });
  });
});
