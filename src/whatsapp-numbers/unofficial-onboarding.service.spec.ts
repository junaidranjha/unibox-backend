import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import type { WhatsAppNumbersService } from './whatsapp-numbers.service';

function configWith(values: Partial<Env>): ConfigService<Env, true> {
  return { get: (key: keyof Env) => values[key] ?? '' } as unknown as ConfigService<Env, true>;
}

const enabled = { UNOFFICIAL_GATEWAY_URL: 'http://gw.internal:3000', UNOFFICIAL_GATEWAY_API_KEY: 'op-key' };

function numbersMock() {
  return {
    create: jest.fn(),
    update: jest.fn(),
    getEntity: jest.fn(),
  } as unknown as jest.Mocked<Pick<WhatsAppNumbersService, 'create' | 'update' | 'getEntity'>>;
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
    const svc = new UnofficialOnboardingService(configWith({}), numbersMock() as never);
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

    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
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

    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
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
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phoneNumber: '14155551234' }));

    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.connected).toBe(true);
    expect(numbers.update).toHaveBeenCalledWith('org1', 'n1', { isActive: true });
  });

  it('does NOT activate when the linked phone does not match displayPhone', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ id: 'sess1', status: 'ready', phoneNumber: '19999999999' }));

    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
    const res = await svc.getConnectionStatus('org1', 'n1');

    expect(res.connected).toBe(false);
    expect(numbers.update).not.toHaveBeenCalledWith('org1', 'n1', { isActive: true });
  });

  it('rejects a non-unofficial number', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number({ provider: WhatsAppProvider.META }));
    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
    await expect(svc.getConnectionStatus('org1', 'n1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requests a pairing code via the gateway', async () => {
    const numbers = numbersMock();
    numbers.getEntity.mockResolvedValue(number());
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ pairingCode: 'ABCD1234', status: 'qr_ready' }));

    const svc = new UnofficialOnboardingService(configWith(enabled), numbers as never);
    const res = await svc.requestPairingCode('org1', 'n1', '14155551234');

    expect(fetchSpy.mock.calls[0][0]).toBe('http://gw.internal:3000/sessions/sess1/pairing-code');
    expect(res).toEqual({ pairingCode: 'ABCD1234', status: 'qr_ready' });
  });
});
