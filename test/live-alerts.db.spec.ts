import { Logger } from '@nestjs/common';
import { MessageDirection, MessageType, PrismaClient, Role, type Message, type Prisma } from '@prisma/client';
import { AlertsService } from 'src/alerts/alerts.service';
import type { LiveAlertDto } from 'src/alerts/dto/live-alert.dto';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import { databaseSuite, testDatabaseUrl } from './test-database';

const WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: false, from: '09:00', to: '18:00', from2: null, to2: null }));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(Date.now() - ms);

databaseSuite('sound and pop-ups', () => {
  let db: PrismaClient;
  let live: LiveAlertsService;
  let otherServer: LiveAlertsService;
  let settings: AlertsService;
  const heard: { to: string; alert: LiveAlertDto }[] = [];
  const realtime = {
    emitAlert: jest.fn((organizationId: string, to: string, alert: LiveAlertDto) => {
      expect(organizationId).toBe(orgId);
      heard.push({ to, alert });
    }),
    emitConversationUpdated: jest.fn(),
  };

  let orgId: string;
  let owner: AuthenticatedUser;
  let sara: AuthenticatedUser; // works on `sales`
  let omar: AuthenticatedUser; // works on `support`
  let sales: string;
  let support: string;
  let serial = Date.now();

  const person = async (organizationId: string, role: Role) => {
    const email = `v${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `Person ${role}`, passwordHash: 'x' } });
    const { id: membershipId } = await db.membership.create({ data: { organizationId, userId: user.id, role, timeZone: 'UTC' } });
    return { userId: user.id, email, organizationId, role, membershipId } as AuthenticatedUser;
  };
  const number = async (displayName: string, staff: AuthenticatedUser[]) =>
    (await db.whatsAppNumber.create({
      data: {
        organizationId: orgId, displayName, phoneNumberId: `8${++serial}`, displayPhone: '+442079460011', accessToken: 't',
        assignments: { create: staff.map(({ userId }) => ({ organizationId: orgId, userId })) },
      },
    })).id;
  const chat = async (whatsappNumberId: string, by?: AuthenticatedUser, contactId?: string) =>
    (await db.conversation.create({
      data: {
        organizationId: orgId, whatsappNumberId, phoneBookName: 'Hannah from the bakery',
        contactId: contactId ?? (await db.contact.create({ data: { organizationId: orgId, waId: `48${++serial}`, profileName: 'Hannah Weiss' } })).id,
        ...(by && { assignment: { create: { organizationId: orgId, userId: by.userId } } }),
      },
    })).id;
  /** A customer's message, stored and announced. They wait from then on. */
  const writes = async (conversationId: string, more: Partial<Prisma.MessageUncheckedCreateInput> = {}): Promise<Message> => {
    const message = await db.message.create({
      data: { organizationId: orgId, conversationId, direction: MessageDirection.INBOUND, status: 'DELIVERED', text: 'Is Friday free?', ...more },
    });
    await db.conversation.updateMany({ where: { id: conversationId, waitingSince: null }, data: { waitingSince: message.createdAt } });
    await live.customerWrote(orgId, message);
    return message;
  };
  const toldTo = () => heard.map((h) => h.to).sort();
  const only = (who: AuthenticatedUser) => heard.filter((h) => h.to === who.userId).map((h) => h.alert);
  const alert = (whatsappNumberId: string, more: object = {}) =>
    ({ whatsappNumberId, sound: true, popup: true, email: true, quiet: 'NEVER' as const, quietDays: [], ...more });
  const always = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, all: true, until: '08:00', from: '20:00', to: '08:00' }));
  const quiet = (who: AuthenticatedUser, ...ids: string[]) =>
    settings.saveNumbers(who, ids.map((id) => alert(id, { quiet: 'DAYS', quietDays: always })));
  /** Their quiet hours end, whatever they were. */
  const quietEnds = (who: AuthenticatedUser) =>
    db.numberAlert.updateMany({ where: { membershipId: who.membershipId }, data: { quiet: 'NEVER' } });

  /** Closed every day, or back to always open. */
  const close = (whatsappNumberId: string, isOn = true) =>
    db.numberHours.upsert({
      where: { whatsappNumberId },
      create: { whatsappNumberId, isOn, timeZone: 'Europe/London', week: WEEK, welcomeText: '', awayText: '' },
      update: { isOn },
    });

  beforeAll(() => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    live = new LiveAlertsService(db as never, realtime as never);
    otherServer = new LiveAlertsService(db as never, realtime as never);
    settings = new AlertsService(db as never);
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    heard.length = 0;
    await db.organization.deleteMany();
    await db.user.deleteMany();
    orgId = (await db.organization.create({ data: { name: 'O', slug: `v${++serial}` } })).id;
    owner = await person(orgId, Role.OWNER);
    sara = await person(orgId, Role.AGENT);
    omar = await person(orgId, Role.AGENT);
    sales = await number('Sales', [sara]);
    support = await number('Support', [omar]);
    const other = await db.organization.create({ data: { name: 'P', slug: `v${++serial}` } });
    await person(other.id, Role.OWNER);
  });

  describe('a customer writes', () => {
    it('in a chat nobody has: whoever sees it is told, with name, number and words', async () => {
      const id = await chat(sales);
      await writes(id);
      expect(toldTo()).toEqual([owner.userId, sara.userId].sort());
      expect(only(sara)[0]).toMatchObject({
        kind: 'MESSAGE', sound: true, popup: true, conversationId: id, whatsappNumberIds: [sales], text: 'Is Friday free?',
        contact: { profileName: 'Hannah Weiss', phoneBookName: 'Hannah from the bakery' },
      });
    });

    it('in the chat of somebody: only they are told, not even the owner', async () => {
      await writes(await chat(sales, omar));
      expect(toldTo()).toEqual([omar.userId]);
    });

    it('nothing is said about what needs no answer, or on a number that is turned off', async () => {
      const id = await chat(sales);
      await writes(id, { type: MessageType.SYSTEM, text: null, metadata: { type: 'revoked' } });
      await db.whatsAppNumber.update({ where: { id: sales }, data: { isActive: false } });
      await writes(id);
      expect(heard).toEqual([]);
    });

    it('and it reaches us a little late: they are told all the same', async () => {
      await writes(await chat(sales), { createdAt: ago(4 * MINUTE) });
      expect(toldTo()).toEqual([owner.userId, sara.userId].sort());
    });

    it('and it reaches us much later: no sound and no pop-up, also not after quiet hours, but the customer waits', async () => {
      const ids = [await chat(sales), await chat(sales), await chat(sales, sara)];
      for (const id of ids) await writes(id, { createdAt: ago(6 * MINUTE) });
      expect(heard).toEqual([]);
      const { waitingSince } = await db.conversation.findUniqueOrThrow({ where: { id: ids[0] } });
      expect(Date.now() - waitingSince!.getTime()).toBeGreaterThan(5 * MINUTE);
      await quiet(sara, sales);
      await writes(await chat(sales), { createdAt: ago(HOUR) });
      await quietEnds(sara);
      await live.sweep();
      expect(heard).toEqual([]);
      await writes(ids[0]!, { text: 'Hello?' }); // the next one is news
      expect(only(sara)).toHaveLength(1);
    });

    it('each person hears it as they chose for this number', async () => {
      await settings.saveNumbers(sara, [alert(sales, { sound: false })]);
      await settings.saveNumbers(owner, [alert(sales, { sound: false, popup: false }), alert(support, { popup: false })]);
      await writes(await chat(sales));
      expect(toldTo()).toEqual([sara.userId]);
      expect(only(sara)[0]).toMatchObject({ sound: false, popup: true });
      await writes(await chat(support));
      expect(only(owner)).toEqual([expect.objectContaining({ sound: true, popup: false, contact: null, text: null })]);
    });

    it('names and words are not even sent to somebody who does not want them on the screen', async () => {
      await settings.update(sara, { popupText: false });
      await writes(await chat(sales));
      expect(only(sara)[0]).toMatchObject({ popup: true, contact: null, text: null, whatsappNumberIds: [sales] });
      expect(JSON.stringify(only(sara))).not.toMatch(/Hannah|Friday/);
      expect(only(owner)[0].text).toBe('Is Friday free?');
    });

    it('trouble with the alert does not make the message fail', async () => {
      const id = await chat(sales);
      realtime.emitAlert.mockImplementationOnce(() => { throw new Error('gone'); });
      await expect(writes(id)).resolves.toBeDefined();
    });
  });

  it('marking a chat as unread, or as read and back, raises the number but tells nobody, also not after quiet hours', async () => {
    const chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never);
    const id = await chat(sales, sara);
    await writes(id);
    await writes(id);
    await quiet(sara, sales);
    heard.length = 0;
    const unread = async (who: AuthenticatedUser, marked: boolean, count?: number) => (await chats.updateUnread(who, id, { marked, count })).unreadCount;

    expect(await unread(owner, true)).toBe(0);
    expect(await unread(sara, false, 2)).toBe(2);
    expect(await unread(sara, false, 0)).toBe(0);
    expect(await unread(sara, true, 2)).toBe(2);
    expect(realtime.emitConversationUpdated).toHaveBeenCalledTimes(4); // everybody's list knows
    await quietEnds(sara);
    await Promise.all([live.sweep(), otherServer.sweep()]);
    expect(heard).toEqual([]);

    await writes(id); // the next message is news all the same
    expect(toldTo()).toEqual([sara.userId]);
  });

  describe('a note names somebody', () => {
    const note = async (text: string, ...who: AuthenticatedUser[]) => ({
      id: 'n', conversationId: await chat(sales, sara), text, authorId: owner.userId, authorName: 'Nora', createdAt: new Date(),
      mentionedUserIds: who.map((w) => w.userId),
    });

    it('only they are told', async () => {
      await live.mentioned(orgId, await note('Can you call her?', sara));
      expect(toldTo()).toEqual([sara.userId]);
      expect(only(sara)[0]).toMatchObject({ kind: 'MENTION', byName: 'Nora', text: 'Can you call her?' });
      await live.mentioned(orgId, await note('For nobody'));
      expect(heard).toHaveLength(1);
    });

    it('not in their quiet hours, and not twice afterwards', async () => {
      await quiet(sara, sales);
      await live.mentioned(orgId, await note('Later', sara));
      await quietEnds(sara);
      await live.sweep();
      expect(heard).toEqual([]);
    });
  });

  describe('quiet hours', () => {
    it('hold everything back, and one alert afterwards counts who still waits', async () => {
      await quiet(sara, sales);
      const [answered, waits, taken] = [await chat(sales), await chat(sales), await chat(sales)];
      await writes(await chat(sales), { createdAt: ago(3 * MINUTE) });
      for (const id of [answered, waits, waits, taken]) await writes(id, { createdAt: ago(MINUTE) });
      expect(only(sara)).toEqual([]);
      expect(only(owner)).toHaveLength(5); // hers are not quiet
      await live.sweep();
      expect(only(sara)).toEqual([]);

      await db.conversation.update({ where: { id: answered }, data: { waitingSince: null } });
      await db.conversationAssignment.create({ data: { conversationId: taken, organizationId: orgId, userId: omar.userId } });
      await quietEnds(sara);
      const seenByBoth = await db.numberAlert.findMany({ where: { heldSince: { not: null } }, include: { membership: true } });
      await Promise.all([live.sweep(), otherServer.sweep()]);
      await otherServer['quietIsOver'](seenByBoth); // it had looked before the first one was done
      await live.sweep();
      expect(only(sara)).toEqual([
        { kind: 'QUIET_OVER', sound: true, popup: true, whatsappNumberIds: [sales], customers: 2, conversationId: null, contact: null, byName: null, text: null },
      ]);
    });

    it('can follow the working hours of the number', async () => {
      await settings.saveNumbers(sara, [alert(sales, { quiet: 'CLOSED' })]);
      expect((await settings.get(sara)).numbers[0].quiet).toBe('CLOSED');
      const id = await chat(sales);
      await writes(id); // no hours, so never closed
      expect(only(sara)).toHaveLength(1);
      await close(sales);
      await writes(id);
      await live.mentioned(orgId, { conversationId: id, mentionedUserIds: [sara.userId], authorName: 'Tom', text: '@Sara' } as never);
      await live.sweep();
      expect(only(sara)).toHaveLength(1);
      expect(only(owner)).toHaveLength(2);
      await close(sales, false); // it opens
      await live.sweep();
      expect(only(sara).at(-1)).toMatchObject({ kind: 'QUIET_OVER', customers: 1 });
    });

    it('do not count customers who already waited before', async () => {
      const early = await chat(sales);
      await writes(early, { createdAt: ago(4 * MINUTE) });
      heard.length = 0;
      await quiet(sara, sales);
      await writes(await chat(sales), { createdAt: ago(MINUTE) });
      await quietEnds(sara);
      await live.sweep();
      expect(only(sara)[0].customers).toBe(1);
    });

    it('count a customer whose message reached us after a newer one', async () => {
      await quiet(sara, sales);
      const newer = await chat(sales);
      await writes(newer, { createdAt: ago(MINUTE) });
      await writes(await chat(sales), { createdAt: ago(2 * MINUTE) });
      await db.conversation.update({ where: { id: newer }, data: { waitingSince: null } });
      await quietEnds(sara);
      await live.sweep();
      expect(only(sara)).toMatchObject([{ kind: 'QUIET_OVER', customers: 1 }]);
    });

    it('count a customer whose message came much later, but only if there is an alert anyway', async () => {
      await quiet(sara, sales);
      await writes(await chat(sales), { createdAt: ago(HOUR) });
      expect(await db.numberAlert.count({ where: { heldSince: { not: null } } })).toBe(0);
      await writes(await chat(sales));
      await writes(await chat(sales), { createdAt: ago(20 * MINUTE) });
      await quietEnds(sara);
      await live.sweep();
      expect(only(sara)).toMatchObject([{ kind: 'QUIET_OVER', customers: 2 }]);
    });

    it('make one alert for several numbers, and count a customer of both once', async () => {
      await quiet(owner, sales, support);
      const first = await chat(sales);
      const { contactId } = await db.conversation.findUniqueOrThrow({ where: { id: first } });
      await writes(first);
      await writes(await chat(support, undefined, contactId));
      await db.numberAlert.updateMany({ where: { whatsappNumberId: support }, data: { sound: false } });
      await quietEnds(owner);
      await live.sweep();
      expect(only(owner)).toHaveLength(1);
      expect(only(owner)[0]).toMatchObject({ customers: 1, sound: true, popup: true });
      expect([...only(owner)[0].whatsappNumberIds].sort()).toEqual([sales, support].sort());
    });

    it('end without a word when everybody was answered, or alerts were turned off meanwhile', async () => {
      await quiet(sara, sales);
      const id = await chat(sales);
      await writes(id);
      await db.conversation.update({ where: { id }, data: { waitingSince: null } });
      await quietEnds(sara);
      await live.sweep();
      await quiet(sara, sales);
      await writes(id);
      await settings.saveNumbers(sara, [alert(sales, { sound: false, popup: false })]);
      await live.sweep();
      expect(only(sara)).toEqual([]);
      expect(await db.numberAlert.count({ where: { heldSince: { not: null } } })).toBe(0);
    });
  });
});
