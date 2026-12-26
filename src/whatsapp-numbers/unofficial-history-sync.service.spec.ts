import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';

it('refuses history sync while QR numbers are off', async () => {
  const numbers = { getEntity: jest.fn() };
  const svc = new UnofficialHistorySyncService(
    { get: () => false } as never,
    {} as never,
    numbers as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await expect(svc.syncInBackground('org1', 'n1')).rejects.toThrow(ServiceUnavailableException);
  expect(numbers.getEntity).not.toHaveBeenCalled();
});

it('refuses to import from a number that is not connected, whose phone may be the wrong one', async () => {
  const numbers = {
    getEntity: async () => ({ provider: 'UNOFFICIAL', externalId: 's1', isConnected: false }),
  };
  const fetchSpy = jest.spyOn(globalThis, 'fetch');
  const svc = new UnofficialHistorySyncService(
    { get: () => true } as never,
    {} as never,
    numbers as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await expect(svc.syncInBackground('org1', 'n1')).rejects.toThrow(/Connect this number first/);
  await expect(svc.sync('org1', 'n1')).rejects.toThrow();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it.each([
  ['refuses', 'no chat 15550002001', 404, 'Gateway refused: status 404, code -/-'],
  ['sends something unreadable', 'chat 15550002001', 200, 'Gateway answer could not be read'],
])('logs neither the customer nor the answer when the gateway %s', async (_what, body, status, reason) => {
  const lines = (['warn', 'debug'] as const).map((level) => jest.spyOn(Logger.prototype, level).mockImplementation());
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }));
  const svc = new UnofficialHistorySyncService(
    { get: () => 'http://gateway.test' } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await svc['resolveLidToPhone']('s1', '15550002001@lid', 'key');
  await svc['fetchMediaMap']('s1', 'key', '15550002001@c.us');
  const logged = lines.flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));
  expect(logged).toEqual([`A hidden phone number was not found: ${reason}`, `Files of a chat not fetched: ${reason}`]);
  [...lines, fetchSpy].forEach((spy) => spy.mockRestore());
});
