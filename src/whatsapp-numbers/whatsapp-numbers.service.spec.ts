import 'reflect-metadata';
import { Prisma, Role } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateWhatsAppNumberDto, UnofficialConnectDto } from './dto/whatsapp-number.dto';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

describe('WhatsAppNumbersService.list', () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const service = new WhatsAppNumbersService({ whatsAppNumber: { findMany } } as never, {} as never, {} as never, {} as never, {} as never);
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
      $queryRaw: jest.fn(),
      $transaction: jest.fn(),
      whatsAppNumber: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(({ data }) => Promise.resolve({ ...row, ...data })),
        update: jest.fn(({ data }) => Promise.resolve({ ...row, ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation((run: (tx: unknown) => unknown) => run(prisma));
    const realtime = { emitNumberUpdated: jest.fn() };
    const credentials = { encrypt: (token: string) => `sealed(${token})` };
    const whatsapp = { findMetaPhone: jest.fn() };
    const service = new WhatsAppNumbersService(prisma as never, realtime as never, credentials as never, {} as never, whatsapp as never);
    return { prisma, realtime, whatsapp, service };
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

  const typed = { ...input, wabaId: '9' };

  it('saves nothing when Meta does not confirm that the token may use the number', async () => {
    const { service, prisma, whatsapp } = setup();
    whatsapp.findMetaPhone.mockRejectedValue(new Error('not in that account'));
    await expect(service.connectMeta('org1', typed)).rejects.toThrow('not in that account');
    expect(whatsapp.findMetaPhone).toHaveBeenCalledWith('9', 'p', 't');
    expect(prisma.whatsAppNumber.create).not.toHaveBeenCalled();
    // Nor does it say whether another workspace has this number.
    expect(prisma.whatsAppNumber.findUnique).not.toHaveBeenCalled();
  });

  it('keeps the phone number Meta reports, not the one typed in', async () => {
    const { service, prisma, whatsapp } = setup();
    whatsapp.findMetaPhone.mockResolvedValue({ id: 'p', displayPhone: '+44 20 7946 0000' });
    prisma.whatsAppNumber.create.mockImplementation(({ data }) => {
      prisma.whatsAppNumber.findUnique.mockResolvedValue({ ...row, ...data });
      return Promise.resolve({ ...row, ...data });
    });
    expect((await service.connectMeta('org1', typed)).displayPhone).toBe('+44 20 7946 0000');
  });

  it('says the number is taken when two people connect it at once', async () => {
    const { service, prisma } = setup();
    prisma.whatsAppNumber.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(service.create('org1', input)).rejects.toThrow(/already connected/);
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
    const dto = plainToInstance(UnofficialConnectDto, { displayName: 'Shop', displayPhone, acceptsRisk: true });
    return { phone: dto.displayPhone, ok: validateSync(dto).length === 0 };
  };

  it.each(['+92 300 1234567', '0092-300-1234567', '92 (300) 1234567'])('reads %s', (typed) => {
    expect(check(typed)).toEqual({ phone: '+923001234567', ok: true });
  });

  it.each(['0300 1234567', '1234', '', 'hello', '+0300 1234567'])('refuses %p', (typed) => {
    expect(check(typed).ok).toBe(false);
  });
});

describe('CreateWhatsAppNumberDto', () => {
  const problems = (ids: object) =>
    validateSync(
      plainToInstance(CreateWhatsAppNumberDto, {
        phoneNumberId: '1', wabaId: '2', displayPhone: '+923001234567', displayName: 'N', accessToken: 't', ...ids,
      }),
    ).map((e) => e.property);

  it('takes only plain numbers as Meta IDs, because they go into a web address', () => {
    expect(problems({ phoneNumberId: ' 106540352242922 ' })).toEqual([]);
    expect(problems({ wabaId: '1/../me', phoneNumberId: '1?x' }).sort()).toEqual(['phoneNumberId', 'wabaId']);
  });
});
