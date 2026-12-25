import { ServiceUnavailableException } from '@nestjs/common';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';

it('refuses history sync while QR numbers are off', () => {
  const numbers = { getEntity: jest.fn() };
  const svc = new UnofficialHistorySyncService(
    { get: () => false } as never,
    numbers as never,
    {} as never,
    {} as never,
  );
  expect(() => svc.syncInBackground('org1', 'n1')).toThrow(ServiceUnavailableException);
  expect(numbers.getEntity).not.toHaveBeenCalled();
});
