import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { monthAt } from 'src/free-replies/free-replies';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MessagesService } from 'src/messages/messages.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppSendError } from 'src/whatsapp/send-error';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LONDON = 'Europe/London';
const FREE = { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service', subtype: 'free_tier' };
const CHARGED = { billable: true, pricing_model: 'PMP', type: 'regular', category: 'service' };
const unix = (at: Date) => String(Math.floor(at.getTime() / 1000));

/** The 1,000 free replies of a number, by what Meta reports. The rules without a database: free-replies.spec.ts. */
databaseSuite('counting free replies', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up' };
  const other = { sendText: jest.fn() };
  let db: PrismaClient;
  let free: FreeRepliesService;
  let blocks: NumberBlocksService;
  let live: WebhookProcessor;
  let messages: MessagesService;
  let chats: ConversationsService;
  const realtime = {
    emitConversationUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(), emitNumberUpdated: jest.fn(), emitNumberAsked: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]),
  };
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let desk: WhatsAppNumber;
  let waba: string;

  const person = async (role: Role, organizationId: string): Promise<AuthenticatedUser> => {
    const email = `f${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Olivia', passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async () => person(Role.OWNER, (await db.organization.create({ data: { name: 'O', slug: `f${++serial}` } })).id);
  const add = async (more: Partial<Prisma.WhatsAppNumberUncheckedCreateInput> = {}): Promise<WhatsAppNumber> => {
    const id = `7${++serial}`;
    const wabaId = more.wabaId ?? waba;
    meta.onboard(wabaId, { id, display_phone_number: `+${id}` });
    meta.tokens.set(`t-${id}`, wabaId);
    return db.whatsAppNumber.create({
      data: {
        organizationId: owner.organizationId, provider: 'META', phoneNumberId: id, wabaId, displayPhone: `+${id}`, displayName: 'Desk',
        accessToken: `t-${id}`, metaLink: 'RECEIVING', createdAt: new Date(Date.now() - 100 * DAY), ...more,
      },
    });
  };
  const status = async (number: WhatsAppNumber, ...statuses: { id: string; errors?: object[]; isForeign?: boolean }[]) => {
    for (const { id, errors, isForeign } of statuses) if (errors && !isForeign) await sentFromHere(number, id);
    await live.process({
      data: {
        kind: 'meta', source: number.provider === 'META' ? 'META' : 'THREESIXTYDIALOG', receivedAt: new Date().toISOString(),
        payload: { object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: { metadata: { phone_number_id: number.phoneNumberId }, statuses } }] }] },
      },
      attemptsMade: 0, opts: {},
    } as never);
  };
  const chat = async (number = desk) => {
    const { organizationId } = number;
    const contact = await db.contact.create({ data: { organizationId, waId: `1${++serial}` } });
    const { id } = await db.conversation.create({ data: { organizationId, whatsappNumberId: number.id, contactId: contact.id, customerWroteAt: new Date() } });
    await db.message.create({ data: { organizationId, conversationId: id, direction: 'INBOUND', text: 'Hi', status: 'DELIVERED', waMessageId: `i${++serial}` } });
    return id;
  };
  const sentFromHere = async (number: WhatsAppNumber, waMessageId: string) =>
    db.message.create({ data: { organizationId: number.organizationId, conversationId: await chat(number), direction: 'OUTBOUND', text: 'Yes', status: 'SENT', waMessageId } });
  const now = () => new Date(Math.floor(Date.now() / 1000) * 1000);
  const event = (id: string, state: string, pricing?: object, at = now(), more: object = {}) => ({ id, status: state, timestamp: unix(at), ...(pricing && { pricing }), ...more });
  const refused = (id: string, at = now()) => event(id, 'failed', undefined, at, { errors: [{ code: 131042, title: 'x', message: 'x' }] });
  /** As if that many had been delivered already. */
  const before = (count: number, number = desk, deliveredAt = now()) =>
    db.deliveredReply.createMany({ data: Array.from({ length: count }, () => ({ whatsappNumberId: number.id, waMessageId: `b${++serial}`, price: 'FREE' as const, deliveredAt, sentAt: deliveredAt })) });
  const about = async (number = desk, viewer = owner) => (await free.list(viewer)).find((f) => f.numberId === number.id);
  const zone = (timeZone: string | null, number = desk) => {
    const id = { organizationId: number.organizationId, wabaId: number.wabaId! };
    return db.metaAccount.upsert({ where: { organizationId_wabaId: id }, create: { ...id, timeZone }, update: { timeZone } });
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
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    free = new FreeRepliesService(db as never, realtime as never);
    blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, free);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, none, none);
    live = new WebhookProcessor(
      db as never, chats, new AssignmentsService(db as never, chats, realtime as never), realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, { isUnwanted: () => false } as never, numbers, blocks,
      { customerWrote: () => Promise.resolve() } as never, { customerWrote: () => Promise.resolve() } as never, free, none, none,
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
    meta.broken = null;
    waba = `9${++serial}`;
    owner = await workspace();
    desk = await add();
    await zone(LONDON);
    jest.clearAllMocks();
  });

  describe('a delivered reply', () => {
    it.each<[string, (id: string) => ReturnType<typeof event>[]]>([
      ['with the price at both', (id) => [event(id, 'sent', FREE), event(id, 'delivered', FREE), event(id, 'read')]],
      ['with the price only when it was sent', (id) => [event(id, 'sent', FREE), event(id, 'delivered')]],
      ['with the price only when it was delivered', (id) => [event(id, 'sent'), event(id, 'delivered', FREE)]],
      ['read at once, so never reported as delivered', (id) => [event(id, 'sent'), event(id, 'read', FREE)]],
      ['in the wrong order', (id) => [event(id, 'read'), event(id, 'delivered'), event(id, 'sent', FREE)]],
      ['reported again and again', (id) => [1, 2, 3].flatMap(() => [event(id, 'sent', FREE), event(id, 'delivered', FREE), event(id, 'read', FREE)])],
    ])('counts once: %s', async (_, events) => {
      for (const e of events(`m${++serial}`)) await status(desk, e);
      expect(await about()).toMatchObject({ used: 1, state: 'FINE' });
    });

    it('counts once when two servers get the same event at the same moment', async () => {
      const events = Array.from({ length: 8 }, () => status(desk, event('same', 'delivered', FREE)));
      await Promise.all(events);
      expect((await about())!.used).toBe(1);
    });

    it('does not count when it was not delivered, was no reply, or followed an advertisement', async () => {
      await status(
        desk,
        event('a', 'sent', FREE),
        event('b', 'sent', FREE), event('b', 'failed'),
        event('c', 'delivered', { ...FREE, category: 'utility' }),
        event('d', 'delivered', { ...FREE, type: 'free_entry_point', subtype: undefined }),
        event('e', 'delivered'),
      );
      expect((await about())!.used).toBe(0);
    });

    it('follows what Meta says about the delivery, not what it expected when it was sent', async () => {
      await status(desk, event('a', 'sent', FREE), event('a', 'delivered', CHARGED));
      expect(await about()).toMatchObject({ state: 'PAID', used: 1000, hasPayment: true });
    });
  });

  it('belongs to the month in which it was delivered, on the clock of the account', async () => {
    const { from } = monthAt(LONDON, new Date());
    await status(desk, event('last', 'delivered', FREE, new Date(from.getTime() - 1000)), event('first', 'delivered', FREE, from));
    expect((await about())!.used).toBe(1);
    // In Los Angeles both were still last month, or it is another month altogether.
    await zone('America/Los_Angeles');
    const there = monthAt('America/Los_Angeles', new Date());
    const isBoth = from.getTime() - 1000 >= there.from.getTime();
    expect(await about()).toMatchObject({ used: isBoth ? 2 : 0, month: there.month, endsAt: there.to });
    // An older event that comes late moves it back.
    await zone(LONDON);
    await status(desk, event('first', 'read', FREE), event('first', 'delivered', FREE, new Date(from.getTime() - 5000)));
    expect((await about())!.used).toBe(0);
  });

  it('starts again with the next month', async () => {
    await before(1000);
    expect((await about())!.state).toBe('OUT');
    const { endsAt } = (await about())!;
    const next = (await free.list(owner, endsAt))[0];
    expect(next).toMatchObject({ state: 'FINE', used: 0 });
    expect((await free.list(owner, new Date(endsAt.getTime() - 1)))[0].state).toBe('OUT');
  });

  it('knows the last free one, the one after it, and that Meta charges then', async () => {
    await before(998);
    await status(desk, event('999', 'delivered', FREE));
    expect(await about()).toMatchObject({ used: 999, state: 'ENDING' });
    await status(desk, event('1000', 'delivered', FREE));
    expect(await about()).toMatchObject({ used: 1000, state: 'OUT', hasPayment: false });
    await status(desk, event('1001', 'delivered', CHARGED));
    expect(await about()).toMatchObject({ used: 1000, state: 'PAID', hasPayment: true });
  });

  it('tells open pages only when it starts to matter', async () => {
    const told = async (used: number) => {
      await db.deliveredReply.deleteMany();
      await before(used - 1);
      realtime.emitNumberUpdated.mockClear();
      await status(desk, event(`n${used}`, 'delivered', FREE), event(`n${used}`, 'read', FREE));
      return realtime.emitNumberUpdated.mock.calls.length;
    };
    expect([await told(799), await told(800), await told(801), await told(949), await told(950), await told(1000)]).toEqual([0, 1, 0, 0, 1, 1]);
  });

  describe('when Meta has no payment method', () => {
    it('is certain once a reply is refused, at once or later, and stays so for the whole month', async () => {
      await before(1000);
      meta.broken = { path: '/messages', status: 400, code: 131042 };
      const sent = await messages.send(owner, await chat(), { text: 'Friday works', clientId: `c${++serial}` } as never);
      expect(sent).toMatchObject({ status: 'FAILED', canRetry: true });
      expect(await about()).toMatchObject({ state: 'REFUSED' });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(owner.organizationId, desk.id);
      realtime.emitNumberUpdated.mockClear();
      await status(desk, refused('later', new Date(Date.now() + 2000)));
      expect(realtime.emitNumberUpdated).not.toHaveBeenCalled(); // nothing new
      const { endsAt } = (await about())!;
      expect((await free.list(owner, endsAt))[0].state).toBe('FINE');
    });

    it('does not say so about the other numbers of the account, which have free replies of their own', async () => {
      const second = await add();
      await status(desk, refused('x'));
      expect([(await about())!.state, (await about(second))!.state]).toEqual(['REFUSED', 'FINE']);
    });

    it('ends when somebody says that Meta has one, for all numbers of the account, until the next refusal', async () => {
      const [second, elsewhere] = [await add(), await add({ wabaId: `8${++serial}` })];
      await zone(LONDON, elsewhere);
      for (const n of [desk, second, elsewhere]) await before(1000, n);
      await status(desk, refused('x', new Date(Date.now() - MINUTE)));
      await free.sayPaid(owner.organizationId, desk.id);
      expect([(await about())!.state, (await about(second))!.state, (await about(elsewhere))!.state]).toEqual(['PAID', 'PAID', 'OUT']);
      await status(desk, refused('old', new Date(Date.now() - MINUTE))); // comes late
      expect((await about())!.state).toBe('PAID');
      await status(desk, refused('new', new Date(Date.now() + 2000)));
      expect([(await about())!.state, (await about(second))!.state]).toEqual(['REFUSED', 'OUT']);
    });

    it('ends when Meta charges for a reply, or delivers a free one after all', async () => {
      const at = (s: number) => new Date(Date.now() + s * 1000);
      await status(desk, refused('x', at(-60)), event('early', 'delivered', CHARGED, at(-90)));
      expect((await about())!.state).toBe('REFUSED'); // it was charged before the refusal
      await status(desk, event('y', 'delivered', FREE, at(-30)));
      expect(await about()).toMatchObject({ state: 'PAID' });
      await status(desk, refused('late', at(-45)));
      expect((await about())!.state).toBe('PAID');
    });

    const T = (s: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + s * 1000);
    it('a free reply sent before the refusal and delivered after it proves nothing', async () => {
      await before(600, desk, T(-300));
      await status(desk, event('phone-off', 'sent', FREE, T(-120)));
      await status(desk, refused('x', T(-60)));
      expect((await about())!.state).toBe('REFUSED');
      await status(desk, event('phone-off', 'delivered', FREE, T(-10)));
      expect((await about())!.state).toBe('REFUSED');
    });
    it('the same with a charged one', async () => {
      await status(desk, event('phone-off', 'sent', CHARGED, T(-120)));
      await status(desk, refused('x', T(-60)));
      await status(desk, event('phone-off', 'delivered', CHARGED, T(-10)));
      expect(await about()).toMatchObject({ state: 'REFUSED', hasPayment: false });
    });
    it('open pages hear that replies are delivered again', async () => {
      await status(desk, refused('x', T(-60)));
      realtime.emitNumberUpdated.mockClear();
      await status(desk, event('y', 'sent', FREE, T(-20)), event('y', 'delivered', FREE, T(-10)));
      expect((await about())!.state).toBe('FINE');
      expect(realtime.emitNumberUpdated).toHaveBeenCalled();
    });
    it('a refusal counts, whichever of the two comes first when Meta charged just before it', async () => {
      for (let i = 0; i < 10; i++) {
        await db.replyCount.deleteMany();
        await db.metaAccount.updateMany({ data: { paymentAt: null } });
        await Promise.all([status(desk, event(`c${i}`, 'delivered', CHARGED, T(-20))), status(desk, refused(`r${i}`, T(-10)))]);
        expect(await about()).toMatchObject({ state: 'REFUSED', hasPayment: false });
        // Whatever was kept of the two, somebody can still say that it is settled.
        await free.sayPaid(owner.organizationId, desk.id);
        expect(await about()).toMatchObject({ hasPayment: true });
      }
    });
    it('is not said because of a message that was not sent from here', async () => {
      await status(desk, { ...refused('theirs'), isForeign: true });
      expect((await about())!.state).toBe('FINE');
      expect(realtime.emitNumberUpdated).not.toHaveBeenCalled();
      await status(desk, refused('ours'));
      expect((await about())!.state).toBe('REFUSED');
      await status(desk, refused('ours')); // reported twice
    });
    it('is not said because of an approved message, which always costs money', async () => {
      const { organizationId } = owner;
      const approved = await db.approvedMessage.create({ data: { organizationId, wabaId: waba, name: 'Hello', text: 'Hello', language: 'en', examples: {} } });
      const { id } = await sentFromHere(desk, 'template');
      await db.message.update({ where: { id }, data: { approvedMessageId: approved.id } });
      const later = { ...refused('template'), isForeign: true }; // stored above
      await status(desk, later, later);
      await messages.refusal(desk, { conversationId: 'x', createdAt: now(), approvedMessageId: approved.id }, new WhatsAppSendError('x', 'x', true, 131042));
      expect((await about())!.state).toBe('FINE');
      await messages.refusal(desk, { conversationId: 'x', createdAt: now() }, new WhatsAppSendError('x', 'x', true, 131042));
      expect((await about())!.state).toBe('REFUSED');
    });
    it('is still noticed when the first try stopped after the message was marked', async () => {
      await sentFromHere(desk, 'half');
      await db.message.updateMany({ where: { waMessageId: 'half' }, data: { status: 'FAILED' } });
      await status(desk, { ...refused('half'), isForeign: true }); // as stored above
      expect((await about())!.state).toBe('REFUSED');
    });
  });

  describe('the time zone of the account', () => {
    it('is asked for within a minute, and until then nothing is counted aloud', async () => {
      await db.metaAccount.deleteMany();
      await db.whatsAppNumber.updateMany({ where: { NOT: { id: desk.id } }, data: { isActive: false } });
      await status(desk, event('a', 'delivered', FREE));
      expect((await about())!.state).toBe('UNKNOWN');
      meta.timeZones.set(waba, '1');
      await blocks.sweep(0);
      expect(await about()).toMatchObject({ state: 'FINE', used: 1, month: monthAt('America/Los_Angeles', new Date()).month });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(owner.organizationId, desk.id);
      // Changed at Meta. A number that is not in Meta's list changes nothing.
      for (const [id, timeZone] of [['58', LONDON], ['9999', LONDON]]) {
        meta.timeZones.set(waba, id);
        await db.whatsAppNumber.update({ where: { id: desk.id }, data: { metaCheckedAt: null } });
        await blocks.sweep(0);
        expect((await db.metaAccount.findFirstOrThrow({ where: { wabaId: waba } })).timeZone).toBe(timeZone);
      }
    });

    it('writes to the log when Meta refuses to tell it, without naming anybody', async () => {
      await db.metaAccount.deleteMany();
      await db.whatsAppNumber.updateMany({ where: { NOT: { id: desk.id } }, data: { isActive: false } });
      meta.broken = { path: `/${waba}`, status: 403, code: 200 };
      await blocks.sweep(0);
      expect((await about())!.state).toBe('UNKNOWN');
      const lines = (Logger.prototype.warn as jest.Mock).mock.calls.map(([line]) => String(line));
      expect(lines).toContain('Meta did not tell the time zone of an account: code 200/-');
      expect(lines.join()).not.toMatch(new RegExp(`${waba}|${desk.id}|${desk.accessToken}`));
    });

    it('is asked for again when Meta gave no answer', async () => {
      await db.metaAccount.deleteMany();
      await db.whatsAppNumber.updateMany({ where: { NOT: { id: desk.id } }, data: { isActive: false } });
      meta.broken = { path: `/${waba}`, status: 500 };
      await blocks.sweep(0);
      const { metaCheckedAt } = await db.whatsAppNumber.findUniqueOrThrow({ where: { id: desk.id } });
      expect(Date.now() - metaCheckedAt!.getTime()).toBeGreaterThan(22 * 60 * MINUTE); // so it is due in an hour
      expect((await about())!.state).toBe('UNKNOWN');
    });
  });

  describe('who sees what', () => {
    it('is in the list for everybody who sees the number, and for nobody else', async () => {
      const agent = await person(Role.AGENT, owner.organizationId);
      expect(await free.list(agent)).toEqual([]);
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: agent.userId } });
      expect((await free.list(agent)).map((f) => f.numberId)).toEqual([desk.id]);
      const stranger = await workspace();
      expect(await free.list(stranger)).toEqual([]);
      await expect(free.sayPaid(stranger.organizationId, desk.id)).rejects.toThrow(NotFoundException);
      await expect(free.hide(stranger, desk.id, 'ENDING')).rejects.toThrow(NotFoundException);
      expect((await about())!.hasPayment).toBe(false);
    });

    it('says nothing about numbers without this limit', async () => {
      const [qr, dialog] = [await add({ provider: 'UNOFFICIAL', wabaId: null }), await add({ provider: 'THREESIXTYDIALOG' })];
      await status(dialog, event('z', 'delivered', FREE));
      await free.noteRefusal(qr, 131042, new Date());
      await status(desk, event('a', 'delivered', FREE, new Date(Date.now() - MINUTE)), event('b', 'delivered', { ...FREE, subtype: 'paid_exempt' }));
      expect(await free.list(owner)).toEqual([]);
      expect(await db.deliveredReply.count({ where: { whatsappNumberId: dialog.id } })).toBe(0);
    });

    it('says since when it is counted, only when that was this month', async () => {
      expect((await about())!.countedFrom).toBeNull();
      const { from } = monthAt(LONDON, new Date());
      const since = new Date(from.getTime() + 5);
      await db.replyCount.create({ data: { whatsappNumberId: desk.id, countedFrom: since } });
      expect((await about())!.countedFrom).toEqual(since);
      const fresh = await add({ createdAt: since });
      expect((await about(fresh))!.countedFrom).toEqual(since);
      await db.replyCount.update({ where: { whatsappNumberId: desk.id }, data: { countedFrom: new Date(from.getTime() - 5) } });
      expect((await about())!.countedFrom).toBeNull();
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { linkChangedAt: since } }); // connected again
      expect((await about())!.countedFrom).toEqual(since);
    });

    it('a notice stays closed for one person: "nearly used up" until next month, "refused" until it happens anew', async () => {
      const admin = await person(Role.ADMIN, owner.organizationId);
      await before(960, desk, new Date(Date.now() - 10_000));
      await free.hide(owner, desk.id, 'REFUSED'); // not what it is now
      expect((await about())!.isHidden).toBe(false);
      await free.hide(owner, desk.id, 'ENDING');
      await free.hide(owner, desk.id, 'ENDING');
      expect([(await about())!.isHidden, (await about(desk, admin))!.isHidden]).toEqual([true, false]);
      await status(desk, refused('x', new Date(Date.now() - 5000)));
      expect(await about()).toMatchObject({ state: 'REFUSED', isHidden: false });
      await free.hide(owner, desk.id, 'REFUSED');
      await status(desk, refused('again', new Date(Date.now() - 4000)));
      expect((await about())!.isHidden).toBe(true);
      await free.sayPaid(owner.organizationId, desk.id);
      await status(desk, refused('anew', new Date(Date.now() + 2000)));
      expect(await about()).toMatchObject({ state: 'REFUSED', isHidden: false });
    });

    it('"used up" is closed until next month, apart from "nearly used up", and a question brings it back', async () => {
      const agent = await person(Role.AGENT, owner.organizationId);
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: agent.userId } });
      await before(999);
      await free.hide(owner, desk.id, 'ENDING');
      await before(1);
      expect(await about()).toMatchObject({ state: 'OUT', isHidden: false });
      await free.hide(owner, desk.id, 'OUT');
      expect((await about())!.isHidden).toBe(true);
      const { endsAt } = (await about())!;
      await before(1000, desk, endsAt);
      expect((await free.list(owner, endsAt))[0]).toMatchObject({ state: 'OUT', isHidden: false });
      await free.ask(agent, desk.id);
      expect((await about())!.isHidden).toBe(false);
    });

    it('an agent asks the owners and admins, once an hour, and only while there is a reason', async () => {
      const { organizationId } = owner;
      const [agent, other, admin] = [await person(Role.AGENT, organizationId), await person(Role.AGENT, organizationId), await person(Role.ADMIN, organizationId)];
      await expect(free.ask(agent, desk.id)).rejects.toThrow(NotFoundException); // not their number
      await db.numberAssignment.createMany({ data: [agent, other].map(({ userId }) => ({ organizationId, whatsappNumberId: desk.id, userId })) });
      await expect(free.ask(agent, desk.id)).rejects.toThrow(ConflictException);
      await before(1000);
      await status(desk, refused('x', new Date(Date.now() + 1000)));
      await free.hide(owner, desk.id, 'REFUSED');
      await Promise.all([free.ask(agent, desk.id), free.ask(agent, desk.id)]);
      await free.ask(other, desk.id);
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(1);
      const [org, to, what] = realtime.emitNumberAsked.mock.calls[0] as unknown as [string, string[], object];
      expect([org, to.sort(), what]).toEqual([organizationId, [owner.userId, admin.userId].sort(), { numberId: desk.id, askedByName: 'Olivia' }]);
      expect(await about(desk, other)).toMatchObject({ askedById: agent.userId, askedByName: 'Olivia', askedAt: expect.any(Date) });
      expect((await about())!.isHidden).toBe(false);
      await db.replyCount.updateMany({ data: { askedAt: new Date(Date.now() - 61 * MINUTE) } });
      expect((await about())!.askedAt).toBeNull();
      await free.ask(other, desk.id);
      expect(realtime.emitNumberAsked).toHaveBeenCalledTimes(2);
    });
  });

  it('forgets what is older than two months, and everything with its number', async () => {
    const add = (id: string, days: number) => db.deliveredReply.create({ data: { whatsappNumberId: desk.id, waMessageId: id, sentAt: new Date(), createdAt: new Date(Date.now() - days * DAY) } });
    await add('old', 63);
    await add('kept', 61);
    await free.forgetOld();
    expect((await db.deliveredReply.findMany({ where: { whatsappNumberId: desk.id } })).map((d) => d.waMessageId)).toEqual(['kept']);
    await db.whatsAppNumber.delete({ where: { id: desk.id } });
    expect(await db.deliveredReply.count({ where: { whatsappNumberId: desk.id } })).toBe(0);
  });
});
