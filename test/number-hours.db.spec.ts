import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type Message, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { validateSync } from 'class-validator';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { NumberHoursDto } from 'src/number-hours/dto/number-hours.dto';
import { AutoMessagesService } from 'src/number-hours/auto-messages.service';
import { NumberHoursService } from 'src/number-hours/number-hours.service';
import { localTime } from 'src/number-hours/working-hours';
import { MessagesService } from 'src/messages/messages.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ANN = '15550002001';
const ago = (ms: number) => new Date(Date.now() - ms);
const unix = (at: Date) => String(Math.floor(at.getTime() / 1000));

/** Working hours, and what an official number says by itself. The rules of the hours: working-hours.spec.ts. */
databaseSuite('hours and automatic messages', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up', AUTO_MESSAGES_ENABLED: true };
  const other = { sendText: jest.fn() }; // 360dialog and QR
  let db: PrismaClient;
  let chats: ConversationsService;
  let messages: MessagesService;
  let live: WebhookProcessor;
  let auto: AutoMessagesService;
  let hours: NumberHoursService;
  let numbers: WhatsAppNumbersService;
  const realtime = {
    emitConversationUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(), emitNumberUpdated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]),
  };
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let desk: WhatsAppNumber;

  const workspace = async (): Promise<AuthenticatedUser> => {
    const email = `r${++serial}@example.test`;
    const org = await db.organization.create({ data: { name: 'O', slug: `r${serial}` } });
    const user = await db.user.create({ data: { email, name: 'Olivia', passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId: org.id, userId: user.id, role: Role.OWNER } });
    return { userId: user.id, email, organizationId: org.id, role: Role.OWNER, membershipId: membership.id };
  };
  const add = async (more: Partial<Prisma.WhatsAppNumberUncheckedCreateInput> = {}): Promise<WhatsAppNumber> => {
    const id = `8${++serial}`;
    meta.onboard('waba', { id, display_phone_number: `+${id}` });
    meta.tokens.set(`t-${id}`, 'waba');
    return db.whatsAppNumber.create({
      data: {
        organizationId: owner.organizationId, provider: 'META', phoneNumberId: id, wabaId: 'waba', displayPhone: `+${id}`,
        displayName: 'Desk', accessToken: `t-${id}`, metaLink: 'RECEIVING', ...more,
      },
    });
  };
  const on = (number: WhatsAppNumber, value: object, attemptsMade = 0) =>
    live.process({
      data: {
        kind: 'meta', source: number.provider === 'META' ? 'META' : 'THREESIXTYDIALOG', receivedAt: new Date().toISOString(),
        payload: { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: { phone_number_id: number.phoneNumberId }, ...value } }] }] },
      },
      attemptsMade, opts: {},
    } as never);
  const inbound = async (sent = new Date(), number = desk, more: object = { type: 'text', text: { body: 'Hello' } }): Promise<string> => {
    const id = `w${++serial}`;
    await on(number, { messages: [{ from: ANN, id, timestamp: unix(sent), ...more }] });
    return id;
  };
  /** What went out by itself, once WhatsApp has answered. */
  const said = async (number = desk): Promise<Message[]> => {
    for (let i = 0; i < 100; i++) {
      const own = await db.message.findMany({ where: { isAutomatic: true, conversation: { whatsappNumberId: number.id } }, orderBy: { createdAt: 'asc' } });
      if (own.every((m) => m.status !== 'PENDING')) return own;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error('still on its way');
  };
  const sent = () => meta.calls.filter((c) => c.endsWith('/messages')).length;
  const week = (open: boolean) => [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open, from: '00:00', to: '00:00', from2: null, to2: null }));
  const save = (more: Partial<NumberHoursDto> = {}, number = desk) =>
    hours.save(number.organizationId, number.id, {
      isOn: false, timeZone: 'Europe/London', week: week(true), daysOff: [], version: 0,
      welcome: { isOn: true, text: 'Welcome!' }, away: { isOn: true, text: 'We are closed. We open again [opening time].' }, ...more,
    });
  const change = async (more: Partial<NumberHoursDto>, number = desk) => {
    const { hours: now } = (await numbers.list({ ...owner, organizationId: number.organizationId })).find((n) => n.id === number.id)!;
    await hours.save(number.organizationId, number.id, { ...now!, ...more });
  };
  const today = () => localTime({ timeZone: 'Europe/London' }, new Date()).slice(0, 10);
  const closedToday = () => ({ isOn: true, daysOff: [{ name: 'Party', from: today(), to: today() }] });
  const theChat = async (number = desk) => {
    const { id } = await db.conversation.findFirstOrThrow({ where: { whatsappNumberId: number.id } });
    return chats.toDto(await chats.loadAccessible(owner, id));
  };

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    env.META_GRAPH_API_URL = await meta.start();
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), other as never, other as never);
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never);
    numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, none, none);
    auto = new AutoMessagesService(db as never, messages, config);
    hours = new NumberHoursService(db as never, realtime as never);
    live = new WebhookProcessor(
      db as never, chats, new AssignmentsService(db as never, chats, realtime as never), realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, { isUnwanted: () => false } as never, numbers, blocks,
      { customerWrote: () => Promise.resolve() } as never, auto,
      { noteStatus: () => Promise.resolve() } as never, none, none,
    );
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await meta.stop();
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    other.sendText.mockImplementation(async () => ({ waMessageId: `o${++serial}` }));
    Object.assign(meta, { calls: [], broken: null });
    await db.organization.deleteMany();
    owner = await workspace();
    desk = await add();
  });

  describe('a customer writes', () => {
    it('for the first time: one welcome, and they still wait', async () => {
      await save();
      await inbound();
      const [welcome, ...rest] = await said();
      expect(rest).toEqual([]);
      expect(welcome).toMatchObject({ text: 'Welcome!', status: 'SENT', sentByUserId: null, clientId: 'auto:welcome' });
      expect(await chats.messageToDto(welcome as never)).toMatchObject({ automatic: 'WELCOME', canRetry: false });
      const waits = await theChat();
      expect(waits).toMatchObject({ unreadCount: 1, status: 'OPEN', lastMessagePreview: 'Hello', lastMessage: { direction: 'INBOUND', automatic: null } });
      expect(waits.waitingSince).not.toBeNull();
      await inbound();
      expect(await said()).toHaveLength(1);
      expect(await theChat()).toMatchObject({ unreadCount: 2, waitingSince: waits.waitingSince });
    });

    it('not for the first time: no welcome, also when it was turned on only now', async () => {
      await inbound();
      await save();
      await inbound();
      expect(await said()).toEqual([]);
    });

    it('for the first time with two messages in one second, on two servers: one welcome', async () => {
      const second = ago(90_000); // from a minute on, WhatsApp's own whole seconds count
      for (let i = 0; i < 2; i++) await inbound(second);
      await save();
      const both = await db.message.findMany();
      expect(new Set(both.map((m) => m.createdAt.getTime())).size).toBe(1);
      await Promise.all(both.map((m) => auto.customerWrote(desk, m)));
      expect(await said()).toHaveLength(1);
    });

    it('in the same second as something we sent: no welcome', async () => {
      await inbound();
      await save();
      const [message] = await db.message.findMany();
      await db.message.create({
        data: { organizationId: owner.organizationId, conversationId: message.conversationId, direction: 'OUTBOUND', status: 'SENT', text: 'Hi', createdAt: message.createdAt },
      });
      await auto.customerWrote(desk, message);
      expect(await said()).toEqual([]);
    });

    it('while closed: only the away message, once until it has been open again', async () => {
      await save(closedToday());
      await inbound();
      await inbound();
      const [away, ...rest] = await said();
      expect(rest).toEqual([]);
      expect(away.text).toBe('We are closed. We open again tomorrow at 00:00.');
      expect((await chats.messageToDto(away as never)).automatic).toBe('AWAY');
      expect((await theChat()).waitingSince).not.toBeNull();
      // Somebody corrects the hours. That does not make it news.
      await change({ away: { isOn: true, text: 'Closed!' }, week: week(true).map((d) => ({ ...d, to: '23:30' })) });
      await inbound();
      expect(await said()).toHaveLength(1);
      // That was two days ago, and since then it closed again, whatever the time is now.
      await db.message.updateMany({ data: { createdAt: ago(2 * DAY) } });
      await inbound();
      expect((await said()).map((m) => m.text)).toEqual([away.text, 'Closed!']);
    });

    it('says it once when it never opens', async () => {
      await save({ isOn: true, week: week(false) });
      await inbound();
      await inbound();
      expect((await said()).map((m) => m.text)).toEqual(['We are closed. We open again soon.']);
    });

    it('while closed without an away message: a newcomer still gets the welcome', async () => {
      await save({ ...closedToday(), away: { isOn: false, text: '' } });
      await inbound();
      expect((await said()).map((m) => m.text)).toEqual(['Welcome!']);
    });

    it('and the event comes twice, also after a failure in between: still one', async () => {
      await save();
      const id = await inbound();
      const event = { messages: [{ from: ANN, id, timestamp: unix(new Date()), type: 'text', text: { body: 'Hello' } }] };
      await on(desk, event);
      await on(desk, event, 1);
      const message = await db.message.findFirstOrThrow({ where: { waMessageId: id } });
      await Promise.all([1, 2, 3].map(() => auto.customerWrote(desk, message)));
      expect(await said()).toHaveLength(1);
      expect(sent()).toBe(1);
    });

    it('while a colleague is answering: nothing', async () => {
      await save({ ...closedToday(), welcome: { isOn: false, text: '' } });
      const quiet = await add();
      await save({ ...closedToday(), welcome: { isOn: false, text: '' } }, quiet);
      for (const number of [desk, quiet]) {
        await change({ isOn: false }, number);
        await inbound(new Date(), number);
        await change({ isOn: true }, number);
      }
      const { id } = await theChat();
      await messages.send(owner, id, { text: 'One moment' } as never);
      await inbound();
      await inbound(new Date(), quiet);
      expect([await said(), await said(quiet)].map((m) => m.length)).toEqual([0, 1]);
      // Refused by WhatsApp, so nobody answered.
      await db.message.updateMany({ where: { text: 'One moment' }, data: { status: 'FAILED' } });
      await inbound();
      expect(await said()).toHaveLength(1);
    });

    it('soon after a colleague answered, although it was closed all the time: nothing', async () => {
      await inbound();
      const { id } = await theChat();
      await messages.send(owner, id, { text: 'One moment' } as never);
      await save({ isOn: true, week: week(false) });
      await inbound();
      expect(await said()).toEqual([]);
      await db.message.updateMany({ where: { text: 'One moment' }, data: { createdAt: ago(61 * MINUTE) } });
      await inbound();
      expect(await said()).toHaveLength(1);
    });

    it('nothing unless it is switched on, here and for the server', async () => {
      await inbound();
      await save({ ...closedToday(), welcome: { isOn: false, text: 'x' }, away: { isOn: false, text: 'x' } });
      await inbound();
      await change({ away: { isOn: true, text: 'Closed' } });
      env.AUTO_MESSAGES_ENABLED = false;
      await inbound();
      env.AUTO_MESSAGES_ENABLED = true;
      expect(await said()).toEqual([]);
      await inbound();
      expect(await said()).toHaveLength(1);
    });

    it.each([
      ['on a phone too', { onPhoneApp: true }],
      ['linked with a QR code', { provider: 'UNOFFICIAL' as const }],
      ['turned off', { isActive: false }],
      ['not connected', { isConnected: false }],
    ])('nothing on a number that is %s', async (_, more) => {
      await inbound();
      await save(closedToday());
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: more });
      const number = await db.whatsAppNumber.findUniqueOrThrow({ where: { id: desk.id } });
      const message = await db.message.findFirstOrThrow({ where: { direction: 'INBOUND' } });
      await auto.customerWrote(number, message);
      expect(await said()).toEqual([]);
      expect([sent(), other.sendText.mock.calls.length]).toEqual([0, 0]);
    });

    it('nothing on a number that WhatsApp has blocked', async () => {
      await save(closedToday());
      await db.numberOutage.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, cause: 'ACCESS', linkedCause: 'BLOCKED', startedAt: ago(HOUR) } });
      await inbound();
      expect(await said()).toEqual([]);
    });

    it('nothing for old messages, imports, reactions, and messages that were deleted', async () => {
      await save(closedToday());
      await inbound(ago(6 * MINUTE));
      const [message] = await db.message.findMany();
      await db.message.update({ where: { id: message.id }, data: { importedAt: new Date() } });
      await auto.customerWrote(desk, await db.message.findUniqueOrThrow({ where: { id: message.id } }), message.createdAt);
      await inbound(new Date(), desk, { type: 'reaction', reaction: { message_id: message.waMessageId, emoji: '👍' } });
      await inbound(new Date(), desk, { type: 'revoke', revoke: { original_message_id: message.waMessageId } });
      expect(await said()).toEqual([]);
      // This one is deleted before it reaches us.
      await inbound(new Date(), desk, { type: 'revoke', revoke: { original_message_id: `w${serial + 2}` } });
      await inbound();
      expect(await said()).toEqual([]);
      await inbound(ago(4 * MINUTE));
      expect(await said()).toHaveLength(1);
    });

    it('two numbers that are both closed do not go on answering each other', async () => {
      const [a, b] = [desk, await add()];
      await save(closedToday(), a);
      await save(closedToday(), b);
      let rounds = 0;
      const arrived: Promise<unknown>[] = [];
      meta.onSend = (from, message, id) => {
        if (++rounds > 20) return;
        const to = from === a.phoneNumberId ? b : a;
        const event = { messages: [{ from, id: `at-${id}`, timestamp: unix(new Date()), type: 'text', text: message.text }] };
        arrived.push(on(to, event));
      };
      await inbound(new Date(), a, { from: b.phoneNumberId, type: 'text', text: { body: 'Hello' } });
      for (let quiet = 0; quiet < 10; quiet++) {
        const before = arrived.length;
        await Promise.all(arrived);
        await new Promise((done) => setTimeout(done, 50));
        if (arrived.length > before) quiet = 0;
      }
      meta.onSend = undefined;
      expect(rounds).toBe(2);
    });

    it('WhatsApp refuses it: people see that, and nobody can send it later', async () => {
      await save();
      meta.broken = { path: '/messages', status: 400, code: 131042 };
      await inbound();
      const [failed] = await said();
      expect(failed.status).toBe('FAILED');
      expect(await chats.messageToDto(failed as never)).toMatchObject({ status: 'FAILED', canRetry: false, automatic: 'WELCOME' });
      await db.message.update({ where: { id: failed.id }, data: { canRetry: true } });
      meta.broken = null;
      await expect(messages.retry(owner, failed.conversationId, failed.id)).rejects.toThrow(ConflictException);
      expect((await theChat()).waitingSince).not.toBeNull();
    });
  });

  describe('changing the hours', () => {
    const read = async () => (await numbers.list(owner)).find((n) => n.id === desk.id)!.hours;

    it('is there for everybody who sees the number, with the number', async () => {
      expect(await read()).toBeNull();
      await save({ isOn: true, daysOff: [{ name: 'B', from: '2036-12-31', to: '2037-01-01' }, { name: 'A', from: '2036-12-25', to: '2036-12-25' }] });
      expect(await read()).toMatchObject({ isOn: true, version: 1, daysOff: [{ name: 'A' }, { name: 'B' }], welcome: { isOn: true, text: 'Welcome!' } });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(owner.organizationId, desk.id);
      const agent = { ...owner, role: Role.AGENT, userId: 'somebody' };
      expect(await numbers.list(agent)).toEqual([]);
    });

    it('does not undo what somebody else saved meanwhile', async () => {
      await save();
      await expect(save({ timeZone: 'UTC' })).rejects.toThrow(ConflictException);
      await save({ timeZone: 'Asia/Karachi', version: 1 });
      await expect(save({ timeZone: 'UTC', version: 1 })).rejects.toThrow(ConflictException);
      expect(await read()).toMatchObject({ timeZone: 'Asia/Karachi', version: 2 });
    });

    it('goes on when a day off is over, which stays in the list', async () => {
      const over = { name: 'Party', from: '2026-01-01', to: '2026-01-02' };
      await save();
      await db.numberHours.update({ where: { whatsappNumberId: desk.id }, data: { daysOff: [over] } });
      await save({ daysOff: [{ ...over, name: 'Big party' }, { name: '', from: today(), to: today() }], version: 1 });
      expect((await read())!.daysOff).toHaveLength(2);
      await save({ daysOff: [], version: 2 });
      await expect(save({ daysOff: [over], version: 3 })).rejects.toThrow('is over');
    });

    it('is not possible from another workspace, nor with hours that cannot be', async () => {
      const stranger = await workspace();
      await expect(hours.save(stranger.organizationId, desk.id, { ...(await (await save(), read()))! })).rejects.toThrow(NotFoundException);
      const wrong: [Partial<NumberHoursDto>, string][] = [
        [{ timeZone: 'Moon/Crater' }, 'time zone'],
        [{ isOn: true, week: week(true).map((d) => ({ ...d, from: '09:00', to: '09:00' })) }, 'same time'],
        [{ daysOff: [{ name: '', from: '2026-02-31', to: '2026-03-01' }] }, 'does not exist'],
        [{ daysOff: [{ name: '', from: '2026-02-02', to: '2026-02-01' }] }, 'before the first'],
        [{ daysOff: [{ name: '', from: '2026-01-01', to: '2026-01-02' }] }, 'is over'],
        [{ daysOff: ['A', 'B'].map((name) => ({ name, from: '2036-01-01', to: '2036-01-01' })) }, 'twice'],
        [{ isOn: true, away: { isOn: true, text: '' } }, 'Write a message'],
      ];
      for (const [more, reason] of wrong) await expect(save({ ...more, version: 1 })).rejects.toThrow(reason);
      expect((await read())!.version).toBe(1);
      // Without hours the page does not show the away message, so it must not stand in the way.
      await save({ away: { isOn: true, text: '' }, version: 1 });
      const refused = (version: number) =>
        validateSync(Object.assign(new NumberHoursDto(), { version })).some((e) => e.property === 'version');
      expect([0, 2 ** 31 - 1, 2 ** 31].map(refused)).toEqual([false, false, true]);
    });
  });
});
