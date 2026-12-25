import { Role } from '@prisma/client';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

describe('WhatsAppNumbersService.list', () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const service = new WhatsAppNumbersService({ whatsAppNumber: { findMany } } as never);
  const whereFor = async (role: Role) => {
    await service.list({ userId: 'u1', role, organizationId: 'org1' });
    return findMany.mock.lastCall[0].where;
  };

  it.each([Role.OWNER, Role.ADMIN])('gives %s every number in the organization', async (role) => {
    expect(await whereFor(role)).toEqual({ organizationId: 'org1' });
  });

  it('gives an agent only numbers they staff or have a conversation on', async () => {
    expect(await whereFor(Role.AGENT)).toEqual({
      organizationId: 'org1',
      OR: [
        { assignments: { some: { organizationId: 'org1', userId: 'u1' } } },
        { conversations: { some: { organizationId: 'org1', assignment: { userId: 'u1' } } } },
      ],
    });
  });
});
