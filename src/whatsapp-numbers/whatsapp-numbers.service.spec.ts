import 'reflect-metadata';
import { Role } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UnofficialConnectDto } from './dto/whatsapp-number.dto';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

describe('WhatsAppNumbersService.list', () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const service = new WhatsAppNumbersService({ whatsAppNumber: { findMany } } as never, {} as never, {} as never, {} as never);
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

describe('WhatsAppNumbersService changes', () => {
  const row = { id: 'n1', organizationId: 'org1', assignments: [{ userId: 'u1' }] };
  const setup = () => {
    const prisma = {
      whatsAppNumber: {
        findUnique: jest.fn().mockResolvedValue(null),
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(({ data }) => Promise.resolve({ ...row, ...data })),
        update: jest.fn(({ data }) => Promise.resolve({ ...row, ...data })),
      },
    };
    const realtime = { emitNumberUpdated: jest.fn() };
    const credentials = { encrypt: (token: string) => `sealed(${token})` };
    const service = new WhatsAppNumbersService(prisma as never, realtime as never, credentials as never, {} as never);
    return { prisma, realtime, service };
  };
  const input = { phoneNumberId: 'p', displayPhone: '+1', displayName: 'N', accessToken: 't' };

  it('saves tokens encrypted, and other changes leave the token alone', async () => {
    const { service, prisma } = setup();
    await service.create('org1', input);
    expect(prisma.whatsAppNumber.create.mock.lastCall![0].data.accessToken).toBe('sealed(t)');
    prisma.whatsAppNumber.findUnique.mockResolvedValue(row);
    await service.update('org1', 'n1', { accessToken: 'new' });
    expect(prisma.whatsAppNumber.update.mock.lastCall![0].data).toEqual({ accessToken: 'sealed(new)' });
    await service.update('org1', 'n1', { displayName: 'N2' });
    expect(prisma.whatsAppNumber.update.mock.lastCall![0].data).toEqual({ displayName: 'N2' });
  });

  it('gives a new number the colour used least in the organization', async () => {
    const { service, prisma } = setup();
    expect((await service.create('org1', input)).color).toBe('BLUE');
    prisma.whatsAppNumber.groupBy.mockResolvedValue([
      { color: 'BLUE', _count: { _all: 1 } },
      { color: 'PURPLE', _count: { _all: 1 } },
    ]);
    expect((await service.create('org1', input)).color).toBe('ORANGE');
    expect(prisma.whatsAppNumber.groupBy.mock.calls[0][0].where).toEqual({ organizationId: 'org1' });
  });

  it('records the connection without touching the on/off switch, and tells the team', async () => {
    const { service, prisma, realtime } = setup();
    prisma.whatsAppNumber.findUnique.mockResolvedValue(row);
    await service.setConnected('org1', 'n1', false);
    expect(prisma.whatsAppNumber.update.mock.calls[0][0].data).toEqual({ isConnected: false });
    expect(realtime.emitNumberUpdated).toHaveBeenCalledWith('org1', 'n1');
  });

  it("cannot change another organization's number", async () => {
    const { service, prisma } = setup();
    prisma.whatsAppNumber.findUnique.mockResolvedValue(row);
    await expect(service.update('org2', 'n1', { displayName: 'x' })).rejects.toThrow(/not found/);
    expect(prisma.whatsAppNumber.update).not.toHaveBeenCalled();
  });
});

describe('UnofficialConnectDto', () => {
  const check = (displayPhone: string) => {
    const dto = plainToInstance(UnofficialConnectDto, { displayName: 'Shop', displayPhone });
    return { phone: dto.displayPhone, ok: validateSync(dto).length === 0 };
  };

  it.each(['+92 300 1234567', '0092-300-1234567', '92 (300) 1234567'])('reads %s', (typed) => {
    expect(check(typed)).toEqual({ phone: '+923001234567', ok: true });
  });

  it.each(['0300 1234567', '1234', '', 'hello', '+0300 1234567'])('refuses %p', (typed) => {
    expect(check(typed).ok).toBe(false);
  });
});
