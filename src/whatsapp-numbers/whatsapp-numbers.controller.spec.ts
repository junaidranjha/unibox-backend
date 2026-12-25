import type { AuthenticatedUser } from 'src/common/types/request.types';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';

it('logs the gateway session out before deleting the number', async () => {
  const calls: string[] = [];
  const numbers = { remove: jest.fn(async () => void calls.push('remove')) };
  const unofficial = { logoutBeforeDelete: jest.fn(async () => void calls.push('logout')) };
  const controller = new WhatsAppNumbersController(
    numbers as never,
    {} as never,
    {} as never,
    unofficial as never,
    {} as never,
  );
  await controller.remove({ organizationId: 'org1' } as AuthenticatedUser, 'n1');
  expect(calls).toEqual(['logout', 'remove']);
  expect(unofficial.logoutBeforeDelete).toHaveBeenCalledWith('org1', 'n1');
});
