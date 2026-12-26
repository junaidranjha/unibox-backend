import type { AuthenticatedUser } from 'src/common/types/request.types';
import { WhatsAppNumbersController } from './whatsapp-numbers.controller';

it('stops the provider before deleting the number', async () => {
  const calls: string[] = [];
  const number = { id: 'n1' };
  const numbers = { getEntity: jest.fn().mockResolvedValue(number), remove: jest.fn(async () => void calls.push('remove')) };
  const unofficial = { logoutBeforeDelete: jest.fn(async () => void calls.push('logout')) };
  const phoneApp = {
    stopBeforeDelete: jest.fn(async () => void calls.push('stop events')),
    stopAfterDelete: jest.fn(async () => void calls.push('stop the rest')),
  };
  const controller = new WhatsAppNumbersController(
    numbers as never,
    {} as never,
    {} as never,
    unofficial as never,
    {} as never,
    phoneApp as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await controller.remove({ organizationId: 'org1' } as AuthenticatedUser, 'n1');
  expect(calls).toEqual(['logout', 'stop events', 'remove', 'stop the rest']);
  expect(phoneApp.stopAfterDelete).toHaveBeenCalledWith([number]);
  expect(unofficial.logoutBeforeDelete).toHaveBeenCalledWith('org1', 'n1');
});

it('refuses numbers with Meta details while that is switched off', () => {
  const numbers = { connectMeta: jest.fn() };
  const none = {} as never;
  const config = { get: (key: string) => key !== 'META_DETAILS_ENABLED' };
  const controller = new WhatsAppNumbersController(numbers as never, none, none, none, none, none, config as never, none, none, none);
  expect(() => controller.create({ organizationId: 'org1' } as AuthenticatedUser, {} as never)).toThrow('not available');
  expect(numbers.connectMeta).not.toHaveBeenCalled();
});
