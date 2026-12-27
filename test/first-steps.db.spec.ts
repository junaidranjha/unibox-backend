import { ApprovedStatus, FirstSteps, MessageDirection, MessageStatus, PrismaClient, Role, WhatsAppProvider } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { FirstStepsService } from 'src/first-steps/first-steps.service';
import { UnofficialConnectDto } from 'src/whatsapp-numbers/dto/whatsapp-number.dto';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import { WhatsAppNumbersController } from 'src/whatsapp-numbers/whatsapp-numbers.controller';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { databaseSuite, testDatabaseUrl } from './test-database';

databaseSuite('first steps', () => {
  let db: PrismaClient;
  let steps: FirstStepsService;
  const env: Record<string, unknown> = {};
  const config = { get: (key: string) => env[key] ?? '' } as never;
  const none = {} as never;
  let serial = Date.now();
  let orgId: string;
  let owner: AuthenticatedUser;

  const person = async (role: Role, name = 'Tom Berg', organizationId = orgId): Promise<AuthenticatedUser> => {
    const email = `s${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async () => (await db.organization.create({ data: { name: 'O', slug: `s${++serial}` } })).id;
  const number = (provider: WhatsAppProvider) =>
    db.whatsAppNumber.create({
      data: { organizationId: orgId, displayName: 'Desk', displayPhone: `+1${++serial}`, phoneNumberId: `n${++serial}`, accessToken: 't', provider },
    });
  const found = async (user = owner) => (await steps.get(user)).steps!;

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: testDatabaseUrl });
    steps = new FirstStepsService(db as never, config);
  });
  beforeEach(async () => {
    Object.assign(env, { APPROVED_MESSAGES_ENABLED: false });
    orgId = await workspace();
    owner = await person(Role.OWNER, 'Nora Adams');
  });
  afterEach(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
  });
  afterAll(() => db.$disconnect());

  it('are open for somebody new, with nothing done', async () => {
    expect(await steps.get(owner)).toEqual({
      state: 'OPEN',
      steps: { hasReplied: false, hasChosenAlerts: false, others: 0, otherName: null, invited: 0, worksAlone: false, approved: null },
    });
  });

  it('are nothing for people from before there were any, whatever is asked', async () => {
    await db.membership.update({ where: { id: owner.membershipId }, data: { firstSteps: null } });
    await steps.update(owner, FirstSteps.OPEN);
    expect(await steps.get(owner)).toEqual({ state: null, steps: null });
  });

  it('are hidden, done and shown again, only for that person', async () => {
    const tom = await person(Role.AGENT);
    await steps.update(owner, FirstSteps.HIDDEN);
    expect(await steps.get(owner)).toMatchObject({ state: 'HIDDEN', steps: { others: 1 } });
    expect((await steps.get(tom)).state).toBe('OPEN');
    await steps.update(owner, FirstSteps.OPEN);
    await steps.update(owner, FirstSteps.DONE);
    expect(await steps.get(owner)).toEqual({ state: 'DONE', steps: null });
    await steps.update(owner, FirstSteps.OPEN); // "Undo" of the last step
    expect((await steps.get(owner)).state).toBe('OPEN');
  });

  it('know that somebody changed their alerts, not that they have a number', async () => {
    const { id } = await number(WhatsAppProvider.META);
    expect((await found()).hasChosenAlerts).toBe(false);
    const tom = await person(Role.AGENT);
    await db.numberAlert.create({ data: { membershipId: owner.membershipId, whatsappNumberId: id, sound: false } });
    await db.membership.update({ where: { id: tom.membershipId }, data: { emailAfter: 60 } });
    expect([(await found()).hasChosenAlerts, (await found(tom)).hasChosenAlerts, (await found(await person(Role.AGENT))).hasChosenAlerts]).toEqual([true, true, false]);
  });

  describe('the first answer', () => {
    let conversationId: string;
    const write = (sentByUserId: string | null, status: MessageStatus, direction: MessageDirection = MessageDirection.OUTBOUND) =>
      db.message.create({ data: { organizationId: orgId, conversationId, direction, status, sentByUserId, text: 'Hi' } });
    beforeEach(async () => {
      const contact = await db.contact.create({ data: { organizationId: orgId, waId: `${++serial}` } });
      const { id } = await number(WhatsAppProvider.META);
      ({ id: conversationId } = await db.conversation.create({ data: { organizationId: orgId, whatsappNumberId: id, contactId: contact.id } }));
    });

    it('counts once it was sent, only for who wrote it', async () => {
      const tom = await person(Role.AGENT);
      await write(null, MessageStatus.SENT); // on the phone, or by itself
      await write(tom.userId, MessageStatus.PENDING);
      await write(tom.userId, MessageStatus.FAILED);
      expect((await found(tom)).hasReplied).toBe(false);
      await write(tom.userId, MessageStatus.DELIVERED);
      expect((await found(tom)).hasReplied).toBe(true);
      expect((await found()).hasReplied).toBe(false);
    });

    it('does not count from another workspace', async () => {
      await write(owner.userId, MessageStatus.SENT);
      const there = { organizationId: await workspace(), userId: owner.userId, role: Role.OWNER };
      const membership = await db.membership.create({ data: there });
      expect((await found({ ...owner, ...there, membershipId: membership.id })).hasReplied).toBe(false);
    });
  });

  it('know the team: invites that still work, for owners and admins, then who came', async () => {
    const invite = (status: 'PENDING' | 'REVOKED', days: number) =>
      db.invite.create({
        data: {
          organizationId: orgId, email: 'x@example.test', tokenHash: `t${++serial}`, status, invitedById: owner.userId,
          expiresAt: new Date(Date.now() + days * 86_400_000),
        },
      });
    await Promise.all([invite('PENDING', 1), invite('PENDING', -1), invite('REVOKED', 1)]);
    expect(await found()).toMatchObject({ invited: 1, others: 0 });
    const tom = await person(Role.AGENT);
    await person(Role.AGENT, 'Somebody Else', await workspace());
    expect(await found()).toMatchObject({ others: 1, otherName: 'Tom Berg' });
    expect(await found(tom)).toMatchObject({ others: 1, otherName: 'Nora Adams', invited: 0 });
    await person(Role.ADMIN, 'Priya Shah');
    expect(await found()).toMatchObject({ others: 2, otherName: null });
  });

  it('remember for the whole workspace that somebody works alone, until they take it back', async () => {
    const other = await workspace();
    await steps.setWorksAlone(orgId, true);
    expect((await found()).worksAlone).toBe(true);
    expect((await db.organization.findUniqueOrThrow({ where: { id: other } })).worksAlone).toBe(false);
    await steps.setWorksAlone(orgId, false);
    expect((await found()).worksAlone).toBe(false);
  });

  it('say how far approved messages are, only where there are any, and not to agents', async () => {
    const add = (status: ApprovedStatus) =>
      db.approvedMessage.create({ data: { organizationId: orgId, wabaId: '1', name: 'A', text: 'A', language: 'en', examples: {}, status } });
    await add(ApprovedStatus.DRAFT);
    expect((await found()).approved).toBeNull();
    env.APPROVED_MESSAGES_ENABLED = true;
    expect((await found()).approved).toBe('NONE');
    await add(ApprovedStatus.REFUSED);
    expect((await found()).approved).toBe('REFUSED');
    await add(ApprovedStatus.WAITING);
    expect((await found()).approved).toBe('SENT');
    await add(ApprovedStatus.APPROVED);
    expect((await found()).approved).toBe('READY');
    expect((await found(await person(Role.AGENT))).approved).toBeNull();
  });

  describe('a number linked with a QR code', () => {
    const live = { emitNumberUpdated: jest.fn() };
    let numbers: WhatsAppNumbersService;
    let controller: WhatsAppNumbersController;
    const dto = { displayName: 'Phone', displayPhone: '+15550001000' };

    beforeEach(() => {
      jest.clearAllMocks();
      Object.assign(env, { NODE_ENV: 'test', UNOFFICIAL_ENABLED: true, UNOFFICIAL_GATEWAY_STUB: true });
      numbers = new WhatsAppNumbersService(db as never, live as never, new CredentialsService(config), none, none);
      const qr = new UnofficialOnboardingService(config, numbers, { syncInBackground: jest.fn() } as never);
      controller = new WhatsAppNumbersController(numbers, none, none, qr, none, none, config, none, none, none);
    });

    it('is refused before anything happens when nobody accepted the risk', () => {
      const isValid = (body: object) => validateSync(plainToInstance(UnofficialConnectDto, { ...dto, ...body })).length === 0;
      expect([isValid({}), isValid({ acceptsRisk: false }), isValid({ acceptsRisk: 'true' }), isValid({ acceptsRisk: true })]).toEqual([
        false, false, false, true,
      ]);
    });

    it('keeps who accepted it and when, also after the number is deleted', async () => {
      const added = await controller.connectViaUnofficial(owner, { ...dto, acceptsRisk: true });
      expect(added.qrRiskAccepted).toBe(true);
      const [consent] = await db.qrConsent.findMany();
      expect(consent).toMatchObject({ organizationId: orgId, userId: owner.userId, whatsappNumberId: added.id });
      expect(Date.now() - consent.acceptedAt.getTime()).toBeLessThan(60_000);
      expect(await controller.unofficialConnectionStatus(owner, added.id)).toHaveProperty('status');
      await db.whatsAppNumber.delete({ where: { id: added.id } });
      expect(await db.qrConsent.findMany()).toMatchObject([{ userId: owner.userId, whatsappNumberId: null }]);
    });

    it('from before we asked shows no code until somebody accepts, once', async () => {
      const { id } = await number(WhatsAppProvider.UNOFFICIAL);
      const priya = await person(Role.ADMIN);
      expect((await numbers.list(owner))[0].qrRiskAccepted).toBe(false);
      for (const ask of [
        () => controller.reconnect(owner, id, {}),
        () => controller.reconnect(owner, id, { acceptsRisk: false }),
        () => controller.unofficialConnectionStatus(owner, id),
        () => controller.unofficialPairingCode(owner, id, { phoneNumber: '15550001000' }),
      ]) {
        await expect(ask()).rejects.toThrow('First accept that WhatsApp may block this number');
      }
      expect(await db.qrConsent.count()).toBe(0);
      await Promise.all([owner, priya].map((user) => numbers.checkQrRisk(user, id, true)));
      expect(await db.qrConsent.count()).toBe(1);
      expect(live.emitNumberUpdated).toHaveBeenCalledWith(orgId, id);
      await controller.reconnect(priya, id, {});
      expect((await numbers.list(owner))[0].qrRiskAccepted).toBe(true);
    });

    it('of another workspace cannot be accepted, and other numbers need no consent', async () => {
      const theirs = await number(WhatsAppProvider.UNOFFICIAL);
      const { id } = await number(WhatsAppProvider.META);
      const stranger = await person(Role.OWNER, 'Eve', await workspace());
      await expect(numbers.checkQrRisk(stranger, theirs.id, true)).rejects.toThrow('not found');
      await numbers.checkQrRisk(owner, id);
      expect(await db.qrConsent.count()).toBe(0);
    });

    it('cannot be connected while QR codes are switched off', async () => {
      env.UNOFFICIAL_ENABLED = false;
      await expect(controller.connectViaUnofficial(owner, { ...dto, acceptsRisk: true })).rejects.toThrow();
      expect([await db.whatsAppNumber.count(), await db.qrConsent.count()]).toEqual([0, 0]);
    });

    it('from before says so while QR codes are switched off, and does not ask for a consent', async () => {
      env.UNOFFICIAL_ENABLED = false;
      const { id } = await number(WhatsAppProvider.UNOFFICIAL);
      for (const ask of [
        () => controller.reconnect(owner, id, {}),
        () => controller.reconnect(owner, id, { acceptsRisk: true }),
        () => controller.unofficialConnectionStatus(owner, id),
        () => controller.unofficialPairingCode(owner, id, { phoneNumber: '15550001000' }),
      ]) {
        await expect(ask()).rejects.toThrow('QR-linked numbers are turned off on this server');
      }
      expect(await db.qrConsent.count()).toBe(0);
    });
  });
});
