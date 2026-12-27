import { ConflictException, ForbiddenException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type ApprovedMessage, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { ApprovedMessagesService } from 'src/approved-messages/approved-messages.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { DailyLimitService } from 'src/approved-messages/daily-limit.service';
import { filledIn, toTemplate } from 'src/approved-messages/text';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { hiddenKey } from 'src/conversations/hidden-number';
import { joinPair } from 'src/conversations/joined-chats';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { validation } from 'src/http-setup';
import { ApprovedSendingService } from 'src/messages/approved-sending.service';
import { MessagesService } from 'src/messages/messages.service';
import { NewChatDto, StartChatDto } from 'src/new-chats/new-chat.dto';
import { NewChatsService } from 'src/new-chats/new-chats.service';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const DAY = 24 * 60 * 60_000;
const TEXT = 'Hello [First name], this is the Example Shop about your question.';
const VALUES = { 'First name': 'Hannah' };
const redisPort = Number(process.env.TEST_REDIS_PORT);

/** Writing to somebody first. What startChat itself checks: approved-sending.db.spec.ts. */
databaseSuite('new chats', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up', APPROVED_MESSAGES_ENABLED: true, UNOFFICIAL_ENABLED: true };
  const realtime = {
    emitMessageCreated: jest.fn(), emitMessageUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitConversationUpdated: jest.fn(),
    emitConversationRemoved: jest.fn(), emitNumberUpdated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]),
  };
  const qr = { sendText: jest.fn() };
  /** Without Redis: counts nothing, but remembers what it was asked. The real one is used below. */
  const rate = { hit: jest.fn(), isRemembered: jest.fn(), remember: jest.fn() };
  let db: PrismaClient;
  let chats: ConversationsService;
  let withRate: (service: unknown) => NewChatsService;
  let service: NewChatsService;
  let messages: MessagesService;
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let anna: AuthenticatedUser;
  let ben: AuthenticatedUser;
  let desk: WhatsAppNumber;
  let shop: WhatsAppNumber;
  let first: ApprovedMessage;
  let sent: Array<Record<string, any>>;
  let logged: string[];

  const person = async (organizationId: string, role: Role, name = 'Olivia'): Promise<AuthenticatedUser> => {
    const email = `n${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async () => person((await db.organization.create({ data: { name: 'Example Shop', slug: `n${++serial}` } })).id, Role.OWNER);
  const phone = (code = '4915') => `+${code}${String(++serial).slice(-9)}`;
  const addNumber = async (staff: AuthenticatedUser[], more: Partial<Prisma.WhatsAppNumberUncheckedCreateInput> = {}) => {
    const { organizationId } = more.organizationId ? { organizationId: more.organizationId } : owner;
    const [wabaId, phoneNumberId, displayPhone] = [String(++serial), String(++serial), phone()];
    meta.onboard(wabaId, { id: phoneNumberId, display_phone_number: displayPhone });
    meta.tokens.set(`t-${wabaId}`, wabaId);
    await db.approvedAccount.create({ data: { organizationId, wabaId, nextReadAt: new Date(Date.now() + DAY), businessId: wabaId } });
    const number = await db.whatsAppNumber.create({
      data: { organizationId, wabaId, phoneNumberId, displayPhone, displayName: 'Desk', accessToken: `t-${wabaId}`, metaLink: 'RECEIVING', ...more },
    });
    for (const { userId } of staff) await db.numberAssignment.create({ data: { organizationId, whatsappNumberId: number.id, userId } });
    return number;
  };
  const addQr = (staff: AuthenticatedUser[]) => addNumber(staff, { provider: 'UNOFFICIAL', wabaId: null, accessToken: '', metaLink: null, displayName: 'Private phone' });
  const make = async (number = desk, more: Partial<Prisma.ApprovedMessageUncheckedCreateInput> = {}) => {
    const n = ++serial;
    const text = more.text ?? TEXT;
    meta.templates.of(number.wabaId!).push({
      id: String(n), name: `m_${n}`, language: 'en', status: 'APPROVED', category: 'UTILITY', rejected_reason: 'NONE',
      components: [{ type: 'BODY', text: toTemplate(text, {}).text }],
    });
    return db.approvedMessage.create({
      data: {
        organizationId: number.organizationId, wabaId: number.wabaId!, name: `Message ${n}`, language: 'en', text, category: 'UTILITY', askedCategory: 'UTILITY',
        examples: {}, status: 'APPROVED', metaName: `m_${n}`, metaId: String(n), purpose: 'ASKED_US', ...more,
      },
    });
  };
  /** A chat that somebody has, or nobody. */
  const chatOf = async (number: WhatsAppNumber, waId: string, holder?: AuthenticatedUser) => {
    const { organizationId } = number;
    const contact = await db.contact.upsert({ where: { organizationId_waId: { organizationId, waId } }, create: { organizationId, waId, name: 'Hannah Example' }, update: {} });
    const conv = await db.conversation.create({ data: { organizationId, whatsappNumberId: number.id, contactId: contact.id, customerWroteAt: new Date(), lastMessageAt: new Date() } });
    if (holder) await db.conversationAssignment.create({ data: { organizationId, conversationId: conv.id, userId: holder.userId, assignedById: holder.userId } });
    return conv;
  };
  const start = (to: string, more: Partial<StartChatDto> = {}): StartChatDto => ({
    whatsappNumberId: desk.id, phone: to, agreed: true, approvedMessageId: first.id, values: VALUES, isAdvertising: false,
    text: filledIn(first.text, VALUES), clientId: `c${++serial}`, ...more,
  });
  const look = (user: AuthenticatedUser, to: string, number = desk) => service.lookUp(user, { whatsappNumberId: number.id, phone: to });
  /** What the chat details say first. */
  const noted = async (user: AuthenticatedUser, id: string) => (await service.permissions(user, id))[0] ?? null;
  const permissions = () => db.contactPermission.findMany({ where: { organizationId: owner.organizationId }, include: { contact: true } });

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...args) => void logged?.push(args.join(' ')));
    env.META_GRAPH_API_URL = await meta.start();
    meta.onSend = (_, body) => sent.push(body);
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, qr as never);
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never, config);
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    const sync = new ApprovedSyncService(config, db as never, whatsapp, credentials, numbers, realtime as never);
    const limit = new DailyLimitService(db as never, sync);
    const list = new ApprovedMessagesService(db as never, whatsapp, sync, limit);
    const approved = new ApprovedSendingService(db as never, chats, sync, limit, list, config);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, approved, sync);
    withRate = (limiter) => new NewChatsService(config, db as never, chats, messages, approved, sync, list, limit, limiter as never);
    service = withRate(rate);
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
    [sent, logged] = [[], []];
    Object.assign(env, { APPROVED_MESSAGES_ENABLED: true, UNOFFICIAL_ENABLED: true });
    qr.sendText.mockImplementation(async () => ({ waMessageId: `q${++serial}` }));
    rate.isRemembered.mockResolvedValue(false);
    owner = await workspace();
    anna = await person(owner.organizationId, Role.AGENT, 'Anna');
    ben = await person(owner.organizationId, Role.AGENT, 'Ben');
    desk = await addNumber([anna, ben]);
    shop = await addNumber([ben], { displayName: 'Shop' });
    first = await make();
  });

  describe('the permission', () => {
    it.each([[undefined], [false], ['false'], ['true'], [1], [null]])('is not there with agreed: %j', async (agreed) => {
      const body = { ...start(phone()), agreed };
      const checked = validation().transform(body, { type: 'body', metatype: StartChatDto });
      await expect(checked).rejects.toMatchObject({ response: { message: [expect.stringContaining('Say first that they agreed')] } });
    });
    it('is stored with who said it and when, together with the chat', async () => {
      const to = phone();
      const { conversationId, message } = await service.start(anna, start(to, { name: 'Hannah' }));
      expect(message).toMatchObject({ status: 'SENT', text: 'Hello Hannah, this is the Example Shop about your question.' });
      expect(sent).toHaveLength(1);
      const [note] = await permissions();
      expect(note).toMatchObject({ userId: anna.userId, contact: { waId: to.slice(1), name: 'Hannah' } });
      expect(await noted(anna, conversationId)).toEqual({ at: note!.at, userId: anna.userId, name: 'Anna', whatsappNumberId: desk.id });
      await expect(noted(await workspace(), conversationId)).rejects.toThrow(NotFoundException);
      expect(await db.conversation.findUniqueOrThrow({ where: { id: conversationId }, include: { assignment: true } })).toMatchObject({ assignment: { userId: anna.userId } });
    });
    it('is asked for each time, and the newest one is shown', async () => {
      const to = phone();
      await service.start(anna, start(to));
      const other = await make(shop);
      const { conversationId } = await service.start(ben, start(to, { whatsappNumberId: shop.id, approvedMessageId: other.id }));
      expect(await permissions()).toHaveLength(2);
      expect(await noted(ben, conversationId)).toMatchObject({ name: 'Ben' });
    });
    it('is not stored when nothing was sent', async () => {
      await expect(service.start(anna, start(phone(), { isAdvertising: true }))).rejects.toMatchObject({ response: { code: 'APPROVED_CHANGED' } });
      expect([await permissions(), sent, await db.contact.count({ where: { organizationId: owner.organizationId } })]).toEqual([[], [], 0]);
    });
    it('goes along when two chats of this customer are joined, and outlives the account of who said it', async () => {
      const { organizationId } = owner;
      // The older chat is from when they hid their number.
      const older = await chatOf(desk, hiddenKey(`DE.${++serial}`), anna);
      await db.conversation.update({ where: { id: older.id }, data: { createdAt: new Date(Date.now() - DAY) } });
      await db.contactPermission.create({ data: { organizationId, contactId: older.contactId, whatsappNumberId: desk.id, userId: anna.userId, at: new Date(Date.now() - DAY) } });
      const contact = await db.contact.create({ data: { organizationId, waId: phone().slice(1) } });
      const newer = await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: contact.id } });
      await joinPair(db, organizationId, [older.id, newer.id], true);
      expect(await db.contact.count({ where: { organizationId } })).toBe(1);
      expect(await permissions()).toMatchObject([{ contactId: contact.id }]);
      expect(await noted(anna, older.id)).toMatchObject({ name: 'Anna' });
      await db.user.delete({ where: { id: anna.userId } });
      expect(await noted(owner, older.id)).toMatchObject({ userId: null, name: null });
    });
    describe('when WhatsApp writes the number in another way', () => {
      const typed = '525512345678';
      const real = '5215512345678';
      const openTo = async (waId: string) => (await service.start(anna, start(`+${waId}`, { name: 'Lucia' }))).conversationId;
      const contactOf = async (id: string) => (await db.conversation.findUniqueOrThrow({ where: { id }, include: { contact: true } })).contact;
      beforeEach(() => void meta.waIds.set(typed, real));
      afterEach(() => meta.waIds.clear());

      it('goes along to the customer we knew by that number, with the name that was typed', async () => {
        const { organizationId } = owner;
        const known = await chatOf(shop, real);
        await db.contact.update({ where: { id: known.contactId }, data: { name: null } });
        const contact = await db.contact.create({ data: { organizationId, waId: typed, name: 'Lucia' } });
        const { id } = await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: contact.id } });
        await db.conversationAssignment.create({ data: { organizationId, conversationId: id, userId: anna.userId } });
        await db.contactPermission.create({ data: { organizationId, contactId: contact.id, whatsappNumberId: desk.id, userId: anna.userId } });
        await chats.learnWaId({ id, organizationId, whatsappNumberId: desk.id }, real);
        expect(await contactOf(id)).toMatchObject({ id: known.contactId, waId: real, name: 'Lucia' });
        expect(await noted(anna, id)).toMatchObject({ name: 'Anna' });
        expect(await db.contact.count({ where: { organizationId } })).toBe(1);
      });

      it('is with both when the typed number has other chats', async () => {
        const { organizationId } = owner;
        await chatOf(shop, real);
        const third = await addNumber([anna]);
        const other = await chatOf(third, typed, anna);
        const id = (await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: other.contactId } })).id;
        await db.conversationAssignment.create({ data: { organizationId, conversationId: id, userId: anna.userId } });
        await db.contactPermission.create({ data: { organizationId, contactId: other.contactId, whatsappNumberId: desk.id, userId: anna.userId } });
        await chats.learnWaId({ id, organizationId, whatsappNumberId: desk.id }, real);
        expect(await contactOf(id)).toMatchObject({ waId: real });
        for (const chat of [id, other.id]) expect(await noted(anna, chat)).toMatchObject({ name: 'Anna' });
        // The other chat follows. Nothing is noted twice.
        await chats.learnWaId({ id: other.id, organizationId, whatsappNumberId: third.id }, real);
        expect(await permissions()).toHaveLength(1);
      });

      it('stays, with its chat, when somebody opens that at the same moment', async () => {
        const { organizationId } = owner;
        await chatOf(await addNumber([]), real);
        const id = (await chatOf(desk, typed)).id;
        const { id: contactId } = await contactOf(id);
        let learned!: Promise<void>;
        const opened = await db.$transaction(async (tx) => {
          const chat = await tx.conversation.create({ data: { organizationId, whatsappNumberId: shop.id, contactId } });
          await tx.contactPermission.create({ data: { organizationId, contactId, whatsappNumberId: shop.id, userId: ben.userId } });
          learned = chats.learnWaId({ id, organizationId, whatsappNumberId: desk.id }, real);
          await new Promise((r) => setTimeout(r, 400));
          return chat;
        });
        await learned;
        expect(await db.conversation.count({ where: { id: { in: [id, opened.id] } } })).toBe(2);
        expect(await noted(owner, opened.id)).toMatchObject({ name: 'Ben' });
      });

      it('is there in the chat that was opened, whichever way the number was typed', async () => {
        meta.waIds.set('5511987654321', '551187654321');
        for (const waId of ['5511987654321', '551187654321']) {
          await db.contact.deleteMany({ where: { organizationId: owner.organizationId } });
          const id = await openTo(waId);
          expect(await contactOf(id)).toMatchObject({ waId: '551187654321', name: 'Lucia' });
          expect(await noted(anna, id)).toMatchObject({ name: 'Anna' });
        }
      });
    });
    it('is null for somebody who wrote first', async () => {
      expect(await noted(anna, (await chatOf(desk, phone().slice(1), anna)).id)).toBeNull();
    });
  });

  describe('what stays with a number', () => {
    it('is what an owner calls somebody on a QR number, and that they agreed there', async () => {
      const [quiet, to] = [await addQr([]), phone()];
      const { conversationId } = await service.start(owner, { whatsappNumberId: quiet.id, phone: to, agreed: true, text: 'Hi', clientId: `c${++serial}`, name: 'Hannah from the clinic' });
      expect(chats.toDto(await chats.loadCurrent(owner, conversationId)).contact).toMatchObject({ name: null, phoneBookName: 'Hannah from the clinic' });
      const { conversation } = await chats.upsertFromInbound({ organizationId: owner.organizationId, whatsappNumberId: desk.id, waId: to.slice(1), profileName: 'Hannah' });
      expect(chats.toDto(await chats.loadCurrent(anna, conversation.id)).contact).toMatchObject({ name: null, phoneBookName: null, profileName: 'Hannah' });
      expect(await service.permissions(anna, conversation.id)).toEqual([]);
      expect(await service.permissions(owner, conversation.id)).toMatchObject([{ userId: owner.userId, whatsappNumberId: quiet.id }]);
      // Whoever works on it may know.
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: quiet.id, userId: anna.userId } });
      expect(await noted(anna, conversation.id)).toMatchObject({ name: 'Olivia', whatsappNumberId: quiet.id });
      // The number is gone. Only those who saw all of them still know.
      await db.whatsAppNumber.delete({ where: { id: quiet.id } });
      expect(await noted(anna, conversation.id)).toBeNull();
      expect(await noted(owner, conversation.id)).toMatchObject({ userId: owner.userId, whatsappNumberId: null });
      expect(await noted({ ...ben, role: Role.ADMIN }, conversation.id)).toMatchObject({ userId: owner.userId });
      // The name went with the chat.
      for (const user of [anna, owner]) {
        expect(chats.toDto(await chats.loadCurrent(user, conversation.id)).contact).toMatchObject({ name: null, phoneBookName: null, profileName: 'Hannah' });
      }
      expect(await service.people(anna, 'clinic')).toEqual([]);
    });
    it('is told only to its writer, owners and admins once the number is removed', async () => {
      const to = phone();
      const other = await make(shop);
      await service.start(ben, start(to, { whatsappNumberId: shop.id, approvedMessageId: other.id }));
      const chat = await chatOf(desk, to.slice(1));
      expect(await noted(anna, chat.id)).toBeNull(); // she does not work on that number
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: shop.id, userId: anna.userId } });
      expect(await noted(anna, chat.id)).toMatchObject({ name: 'Ben' });
      await db.whatsAppNumber.delete({ where: { id: shop.id } });
      expect(await noted(anna, chat.id)).toBeNull();
      for (const user of [ben, owner]) expect(await noted(user, chat.id)).toMatchObject({ name: 'Ben', whatsappNumberId: null });
    });
    it('is not lost, and not shown to more people, when the customer turns out to be another contact', async () => {
      const { organizationId } = owner;
      const [quiet, typed, real] = [await addQr([]), '525512345678', '5215512345678'];
      const { conversationId } = await service.start(owner, { whatsappNumberId: quiet.id, phone: `+${typed}`, agreed: true, text: 'Hi', clientId: `c${++serial}`, name: 'Lucia from the clinic' });
      const known = await chatOf(desk, real, anna);
      await db.contact.update({ where: { id: known.contactId }, data: { name: null } });
      await chats.learnWaId({ id: conversationId, organizationId, whatsappNumberId: quiet.id }, real);
      expect(chats.toDto(await chats.loadCurrent(owner, conversationId)).contact).toMatchObject({ waId: real, phoneBookName: 'Lucia from the clinic' });
      expect(chats.toDto(await chats.loadCurrent(anna, known.id)).contact).toMatchObject({ waId: real, name: null, phoneBookName: null });
      expect(await noted(anna, known.id)).toBeNull();
      for (const id of [known.id, conversationId]) expect(await noted(owner, id)).toMatchObject({ whatsappNumberId: quiet.id });
    });
    it('is told to agents for the numbers they work on, each number once, that of the chat first', async () => {
      const to = phone();
      const other = await make(shop);
      const mine = await service.start(anna, start(to));
      await service.start(ben, start(to, { whatsappNumberId: shop.id, approvedMessageId: other.id }));
      const both = [{ name: 'Anna', whatsappNumberId: desk.id }, { name: 'Ben', whatsappNumberId: shop.id }];
      expect(await service.permissions(owner, mine.conversationId)).toMatchObject(both);
      expect(await service.permissions(anna, mine.conversationId)).toMatchObject([both[0]]);
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: shop.id, userId: anna.userId } });
      expect(await service.permissions(anna, mine.conversationId)).toMatchObject(both);
    });
    it('is a typed name when others know this customer without one', async () => {
      const to = phone();
      const known = await chatOf(shop, to.slice(1), ben);
      await db.contact.update({ where: { id: known.contactId }, data: { name: null } });
      const { conversationId } = await service.start(anna, start(to, { name: 'Mrs Example' }));
      expect(chats.toDto(await chats.loadCurrent(anna, conversationId)).contact).toMatchObject({ name: null, phoneBookName: 'Mrs Example' });
      expect(chats.toDto(await chats.loadCurrent(ben, known.id)).contact).toMatchObject({ name: null, phoneBookName: null });
    });
    it('keeps a typed name when two chats are joined', async () => {
      const { organizationId } = owner;
      const older = await chatOf(desk, hiddenKey(`DE.${++serial}`), anna);
      await db.conversation.update({ where: { id: older.id }, data: { createdAt: new Date(Date.now() - DAY) } });
      const contact = await db.contact.create({ data: { organizationId, waId: phone().slice(1) } });
      const newer = await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: contact.id, phoneBookName: 'Mrs Example' } });
      await joinPair(db, organizationId, [older.id, newer.id], true);
      expect(await db.conversation.findUnique({ where: { id: older.id } })).toMatchObject({ phoneBookName: 'Mrs Example' });
    });
  });

  describe('at the same moment', () => {
    it('a chat stays, with its message and permission, when two others of this customer are joined', async () => {
      Object.assign(env, { HIDDEN_NUMBERS_ENABLED: true });
      const { organizationId } = owner;
      const sister = await addNumber([], { wabaId: desk.wabaId!, accessToken: desk.accessToken });
      meta.onboard(desk.wabaId!, { id: sister.phoneNumberId, display_phone_number: sister.displayPhone });
      const real = await chatOf(desk, phone().slice(1));
      const uid = `DE.${++serial}`;
      const hidden = await db.contact.create({ data: { organizationId, waId: hiddenKey(uid) } });
      const second = await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: hidden.id, customerUserId: uid, customerWroteAt: new Date(), lastMessageAt: new Date() } });
      await db.chatEvent.create({ data: { organizationId, conversationId: second.id, kind: 'SECOND_CHAT', sourceId: real.id, at: new Date() } });
      let joined: Promise<string> | undefined;
      const { conversationId } = await messages.startChat(owner, sister.id, { contactId: hidden.id }, start(''), async (tx, { contactId }) => {
        await tx.contactPermission.create({ data: { organizationId, contactId, userId: owner.userId, whatsappNumberId: sister.id } });
        joined = chats.joinIfWaiting(organizationId, second.id, true);
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await joined;
      env.HIDDEN_NUMBERS_ENABLED = false;
      expect(await db.message.count({ where: { conversationId, status: 'SENT' } })).toBe(1);
      expect([sent.length, await db.conversation.count({ where: { organizationId } })]).toEqual([1, 2]);
      expect(await noted(owner, conversationId)).toMatchObject({ userId: owner.userId, whatsappNumberId: sister.id });
    });
    it('an approved message goes out, and the number is learned, when a receipt reveals the customer in that moment', async () => {
      Object.assign(env, { HIDDEN_NUMBERS_ENABLED: true });
      const { organizationId } = owner;
      const outcomes: string[] = [];
      for (let i = 0; i < 24; i++) {
        const [uid, real] = [`DE.${++serial}`, phone().slice(1)];
        const hidden = await db.contact.create({ data: { organizationId, waId: hiddenKey(uid) } });
        const chat = await db.conversation.create({ data: { organizationId, whatsappNumberId: desk.id, contactId: hidden.id, customerUserId: uid } });
        await db.contact.create({ data: { organizationId, waId: real } });
        // Each holds what the other one needs: the database stops one of them, which then has to try again.
        const both = await Promise.allSettled([
          messages.sendApproved(owner, chat.id, { approvedMessageId: first.id, values: VALUES, isAdvertising: false, text: filledIn(first.text, VALUES), clientId: `c${++serial}`, agreed: true }),
          new Promise((resolve) => setTimeout(resolve, i % 12)).then(() => chats.noteRecipient(organizationId, chat.id, { waId: real, userId: uid })),
        ]);
        const now = await db.conversation.findUniqueOrThrow({ where: { id: chat.id }, include: { contact: true, messages: true } });
        outcomes.push([...both.map((r) => r.status), now.contact.waId === real, now.messages.map((m) => m.status)].join(' '));
      }
      env.HIDDEN_NUMBERS_ENABLED = false;
      expect(new Set(outcomes)).toEqual(new Set(['fulfilled fulfilled true SENT']));
      expect(sent).toHaveLength(24);
      expect(await permissions()).toHaveLength(24);
    }, 90_000);
    it('many people can start a chat, also with few connections to the database', async () => {
      const small = new PrismaClient({ datasources: { db: { url: `${testDatabaseUrl}?connection_limit=5` } } });
      const people = await Promise.all(Array.from({ length: 12 }, () => person(owner.organizationId, Role.AGENT)));
      for (const p of people) await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: p.userId } });
      const all = [service, messages, chats] as unknown as { prisma: PrismaClient }[];
      all.forEach((s) => (s.prisma = small));
      const done = await Promise.allSettled(people.map((p) => service.start(p, start(phone()))));
      all.forEach((s) => (s.prisma = db));
      await small.$disconnect();
      expect([done.filter((d) => d.status === 'fulfilled').length, sent.length]).toEqual([12, 12]);
    });
  });

  describe('nothing is sent twice', () => {
    it('a repeat of the same request gets the same answer', async () => {
      const dto = start(phone());
      const [a, b] = [await service.start(anna, dto), await service.start(anna, dto)];
      expect(b).toMatchObject({ conversationId: a.conversationId, message: { id: a.message.id } });
      expect([sent.length, (await permissions()).length]).toEqual([1, 1]);
    });
    it('two requests at the same moment', async () => {
      const dto = start(phone());
      const both = await Promise.all([service.start(anna, dto), service.start(anna, dto)]);
      expect(new Set(both.map((b) => b.message.id)).size).toBe(1);
      expect([sent.length, (await permissions()).length]).toEqual([1, 1]);
    });
    it('two people write to the same person at the same moment', async () => {
      const to = phone();
      const both = await Promise.allSettled([service.start(anna, start(to)), service.start(ben, start(to))]);
      expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
      const refused = both.find((b) => b.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toBeInstanceOf(ConflictException);
      const answer = refused.reason.getResponse();
      expect(answer).toMatchObject({ code: 'TEAMMATE_HAS_CHAT' });
      expect(answer).not.toHaveProperty('conversationId');
      expect([sent.length, (await permissions()).length, await db.conversation.count({ where: { organizationId: owner.organizationId } })]).toEqual([1, 1, 1]);
    });
    it('one mobile number written in two ways is one person', async () => {
      await service.start(anna, start('+55 11 98765 4321'));
      await expect(service.start(anna, start('+55 11 8765 4321'))).rejects.toMatchObject({ response: { code: 'CHAT_EXISTS' } });
      expect(await look(anna, '+55 11 8765 4321')).toMatchObject({ kind: 'OPEN' });
      expect(sent).toHaveLength(1);
    });
  });

  describe('looking somebody up', () => {
    it('finds the chat this person can open', async () => {
      const to = phone();
      const chat = await chatOf(desk, to.slice(1), anna);
      expect(await look(anna, to)).toEqual({
        kind: 'OPEN', chats: [{ conversationId: chat.id, whatsappNumberId: desk.id }], isElsewhere: false,
        contact: expect.objectContaining({ name: 'Hannah Example' }), ownNumberId: null, isInUnitedStates: false,
      });
    });
    it('says of a colleague’s chat on this number only that there is one', async () => {
      const to = phone();
      await chatOf(desk, to.slice(1), ben);
      expect(await look(anna, to)).toEqual({ kind: 'TEAMMATE', chats: [], isElsewhere: false, contact: null, ownNumberId: null, isInUnitedStates: false });
    });
    it('says of a chat on another number only that there is one', async () => {
      const to = phone();
      await chatOf(shop, to.slice(1), ben);
      expect(await look(anna, to)).toEqual({ kind: 'NEW', chats: [], isElsewhere: true, contact: null, ownNumberId: null, isInUnitedStates: false });
      // It is a notice, not a refusal.
      expect((await service.start(anna, start(to))).message.status).toBe('SENT');
    });
    it('also when the number is written in the other way', async () => {
      await chatOf(shop, '5511987654321', ben);
      expect(await look(anna, '+55 11 8765 4321')).toMatchObject({ kind: 'NEW', isElsewhere: true });
    });
    it('says nothing about a chat on a colleague’s QR number, which can be a private phone', async () => {
      const to = phone();
      const theirs = await addQr([ben]);
      await chatOf(theirs, to.slice(1), ben);
      expect(await look(anna, to)).toMatchObject({ kind: 'NEW', isElsewhere: false, contact: null });
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: theirs.id, userId: anna.userId } });
      expect(await look(anna, to)).toMatchObject({ kind: 'NEW', isElsewhere: true, contact: null });
    });
    it('shows owners and admins the chat itself', async () => {
      const to = phone();
      const chat = await chatOf(shop, to.slice(1), ben);
      expect(await look(owner, to)).toMatchObject({ kind: 'NEW', isElsewhere: false, chats: [{ conversationId: chat.id, whatsappNumberId: shop.id }] });
    });
    it('knows nothing of another workspace', async () => {
      const to = phone();
      await chatOf(desk, to.slice(1), ben);
      const stranger = await workspace();
      const theirs = await addNumber([], { organizationId: stranger.organizationId });
      expect(await look(stranger, to, theirs)).toMatchObject({ kind: 'NEW', isElsewhere: false, chats: [], contact: null });
      await expect(look(stranger, to)).rejects.toThrow(NotFoundException);
      await expect(service.start(stranger, start(to))).rejects.toThrow(NotFoundException);
    });
    it('does not answer about somebody by their id, unless this person has a chat with them', async () => {
      const { contactId } = await chatOf(shop, phone().slice(1), ben);
      await expect(service.lookUp(anna, { whatsappNumberId: desk.id, contactId })).rejects.toThrow(NotFoundException);
      expect(await service.lookUp(ben, { whatsappNumberId: desk.id, contactId })).toMatchObject({ kind: 'NEW', chats: [{ whatsappNumberId: shop.id }] });
      await expect(service.start(anna, { ...start(''), phone: undefined, contactId })).rejects.toThrow(NotFoundException);
      expect(sent).toHaveLength(0);
    });
    it('follows somebody who was chosen when their two chats are joined meanwhile, also when sending', async () => {
      const { organizationId } = owner;
      const second = await make(shop);
      const older = await chatOf(desk, phone().slice(1), ben);
      await db.conversation.update({ where: { id: older.id }, data: { createdAt: new Date(Date.now() - DAY) } });
      const gone = await chatOf(desk, hiddenKey(`DE.${++serial}`), ben);
      const to = { whatsappNumberId: shop.id, contactId: gone.contactId, chatId: gone.id };
      await joinPair(db, organizationId, [older.id, gone.id], true);
      const left = await db.conversation.findFirstOrThrow({ where: { organizationId } });
      const lost = left.contactId === gone.contactId ? older : gone;
      Object.assign(to, { contactId: lost.contactId, chatId: lost.id });
      expect(await db.contact.count({ where: { id: lost.contactId } })).toBe(0);
      expect(await service.lookUp(ben, to)).toMatchObject({ kind: 'NEW', contact: { id: left.contactId }, chats: [{ conversationId: left.id }] });
      await expect(service.lookUp(anna, { ...to, whatsappNumberId: desk.id })).rejects.toThrow('Choose them again');
      const { conversationId } = await service.start(ben, { ...start(''), ...to, phone: undefined, approvedMessageId: second.id });
      expect(await db.conversation.findUnique({ where: { id: conversationId } })).toMatchObject({ contactId: left.contactId, whatsappNumberId: shop.id });
      expect(sent).toHaveLength(1);
    });
    it('a chat is no way to ask about somebody whom this person cannot see', async () => {
      const theirs = await chatOf(shop, phone().slice(1), ben);
      for (const contactId of [theirs.contactId, 'nobody']) {
        await expect(service.lookUp(anna, { whatsappNumberId: desk.id, contactId, chatId: theirs.id })).rejects.toThrow('Choose them again');
      }
      const stranger = await workspace();
      const number = await addNumber([], { organizationId: stranger.organizationId });
      await expect(service.lookUp(stranger, { whatsappNumberId: number.id, contactId: theirs.contactId, chatId: theirs.id })).rejects.toThrow('Choose them again');
    });
    it('knows the company’s own numbers, but not a colleague’s QR number', async () => {
      expect(await look(anna, desk.displayPhone)).toMatchObject({ kind: 'OWN', ownNumberId: desk.id });
      expect(await look(anna, shop.displayPhone)).toMatchObject({ kind: 'OWN', ownNumberId: null });
      const theirs = await addQr([ben]);
      expect(await look(anna, theirs.displayPhone)).toMatchObject({ kind: 'NEW', ownNumberId: null });
      expect(await look(owner, theirs.displayPhone)).toMatchObject({ kind: 'OWN', ownNumberId: theirs.id });
      await expect(service.start(anna, start(shop.displayPhone))).rejects.toThrow('belongs to your own company');
      expect(sent).toHaveLength(0);
    });
    it('says who lives in the United States', async () => {
      expect(await look(anna, '+1 212 555 0123')).toMatchObject({ isInUnitedStates: true });
      expect(await look(anna, '+1 604 555 0123')).toMatchObject({ isInUnitedStates: false });
    });
    it('is not for a number that this person does not work on', async () => {
      await expect(look(anna, phone(), shop)).rejects.toThrow(ForbiddenException);
      await expect(service.start(anna, start(phone(), { whatsappNumberId: shop.id }))).rejects.toThrow(ForbiddenException);
    });
    it('writes to the log who asked, never about whom', async () => {
      const to = phone();
      await look(anna, to);
      await service.start(anna, start(to));
      const about = logged.filter((l) => l.startsWith('Look-up'));
      expect(about).toEqual([`Look-up by ${anna.userId} for number ${desk.id}: NEW`]);
      expect(logged.join(' ')).not.toContain(to.slice(-8));
    });
    it('leaves it to the page to ask about a number of a kind that is not in use yet', async () => {
      expect(await look(anna, '+49 15123')).toMatchObject({ kind: 'NEW' });
    });
    it.each(['+52 1 55 1234 5678', '+5215512345678', '+52 (1) 55-1234-5678', '+52 55 1234 5678'])('knows a Mexican mobile written as %j', async (typed) => {
      const checked = (await validation().transform({ whatsappNumberId: desk.id, phone: typed }, { type: 'body', metatype: NewChatDto })) as NewChatDto;
      expect(await service.lookUp(anna, checked)).toMatchObject({ kind: 'NEW' });
      const { conversationId } = await service.start(anna, start(typed));
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to).toBe('+525512345678');
      // Their chat is found whichever way the number is written.
      for (const to of ['+52 1 55 1234 5678', '+525512345678']) {
        expect(await look(anna, to)).toMatchObject({ kind: 'OPEN', chats: [{ conversationId }] });
      }
    });
    it.each(['0151 23456789', '15123456789', '+49', '+49 151', '+49 1512', '', '+49 151234567890123', '+49151234567890123456', '+0 123 456 789', '+999 12345678'])('refuses %j', async (typed) => {
      const checked = validation().transform({ whatsappNumberId: desk.id, phone: typed }, { type: 'body', metatype: NewChatDto });
      await expect(checked.then((dto: NewChatDto) => service.lookUp(anna, dto))).rejects.toMatchObject({ status: 400 });
      expect(rate.hit).not.toHaveBeenCalled();
    });
  });

  (redisPort ? describe : describe.skip)('how many numbers one person can look up', () => {
    let limiter: RateLimitService;
    beforeAll(async () => {
      const values: Record<string, unknown> = { REDIS_HOST: '127.0.0.1', REDIS_PORT: redisPort, REDIS_PASSWORD: '' };
      limiter = new RateLimitService({ get: (key: string) => values[key] } as never);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    afterAll(() => limiter.onModuleDestroy());
    const status = (work: Promise<unknown>) => work.then(() => 200, (e: HttpException) => e.getStatus());

    it('30 different ones in an hour, whichever way it is asked, and the same one as often as needed', async () => {
      const own = withRate(limiter);
      const ask = (user: AuthenticatedUser, to: string, number = desk) => status(own.lookUp(user, { whatsappNumberId: number.id, phone: to }));
      const known = phone();
      expect(await ask(ben, known)).toBe(200);
      const all = await Promise.all(Array.from({ length: 29 }, () => ask(ben, phone())));
      expect(new Set(all)).toEqual(new Set([200]));
      expect(await ask(ben, phone())).toBe(429);
      expect(await status(own.start(ben, start(phone())))).toBe(429); // sending does not get around it
      expect(await ask(ben, phone(), shop)).toBe(429);
      expect(await ask(ben, known)).toBe(200);
      expect(await ask(ben, known, shop)).toBe(200);
      expect(await ask(anna, phone())).toBe(200); // everybody has their own
      expect(sent).toHaveLength(0);
    });
    it('none at all while nobody can count', async () => {
      const broken = new RateLimitService({ get: (key: string) => ({ REDIS_HOST: '127.0.0.1', REDIS_PORT: 1 })[key] } as never);
      const own = withRate(broken);
      expect(await status(own.lookUp(anna, { whatsappNumberId: desk.id, phone: phone() }))).toBe(503);
      expect(await status(own.start(anna, start(phone())))).toBe(503);
      broken.onModuleDestroy();
      expect(sent).toHaveLength(0);
    });
  });

  describe('from a QR number', () => {
    const own = (to: string, whatsappNumberId: string): StartChatDto => ({ whatsappNumberId, phone: to, agreed: true, text: 'Hello from us', clientId: `c${++serial}` });

    it('only owners and admins write first, and also there only with the permission noted', async () => {
      const number = await addQr([anna]);
      const to = phone();
      await expect(service.start(anna, own(to, number.id))).rejects.toThrow('Only owners and admins');
      await expect(look(anna, to, number)).rejects.toThrow('Only owners and admins');
      expect((await service.start(owner, own(to, number.id))).message).toMatchObject({ text: 'Hello from us', status: 'SENT' });
      expect(await permissions()).toMatchObject([{ userId: owner.userId }]);
      expect(qr.sendText).toHaveBeenCalledTimes(1);
    });
    it('own words do not go out from an official number', async () => {
      await expect(service.start(owner, own(phone(), desk.id))).rejects.toThrow('only lets you start with a message it has approved');
      expect(await permissions()).toEqual([]);
    });
  });

  describe('what can be sent', () => {
    it('is told for each number this person works on, also what is still in the way', async () => {
      await make(desk, { status: 'WAITING', purpose: 'FIRST_MESSAGE', name: 'First message' });
      await make(desk, { purpose: 'ASK_NUMBER' });
      await make(shop);
      const { isKnown, numbers } = await service.options(anna);
      expect(isKnown).toBe(false);
      expect(numbers.map((n) => [n.whatsappNumberId, n.limitReached])).toEqual([[desk.id, false]]);
      expect(numbers[0]!.messages).toMatchObject([
        { name: 'First message', purpose: 'FIRST_MESSAGE', state: 'waiting', text: '' },
        { id: first.id, purpose: 'ASKED_US', state: 'ready', text: TEXT, isAdvertising: false },
      ]);
      expect((await service.options(owner)).numbers).toHaveLength(2);
    });
    it('says from which number nobody can write first today', async () => {
      await db.approvedAccount.updateMany({ where: { wabaId: desk.wabaId! }, data: { dailyLimit: 1, limitReadAt: new Date() } });
      await service.start(anna, start(phone()));
      expect((await service.options(anna)).numbers).toMatchObject([{ limitReached: true }]);
      await expect(service.start(anna, start(phone()))).rejects.toMatchObject({ response: { code: 'DAILY_LIMIT' } });
      expect(await permissions()).toHaveLength(1);
    });
  });

  it('suggests people from the chats this person can see, never others', async () => {
    const [mine, theirs] = [phone(), phone()];
    const chat = await chatOf(desk, mine.slice(1), anna);
    await chatOf(desk, theirs.slice(1), ben);
    const [found, ...more] = await service.people(anna, 'hannah');
    expect(more).toEqual([]);
    expect(found).toMatchObject({ contact: { name: 'Hannah Example' }, chats: [{ conversationId: chat.id, whatsappNumberId: desk.id }] });
    expect(await service.people(anna, theirs.slice(-7))).toEqual([]);
    expect(await service.people(owner, 'hannah')).toHaveLength(2);
    expect(await service.people(await workspace(), 'hannah')).toEqual([]);
  });

  it('does not exist while both switches are off', async () => {
    Object.assign(env, { APPROVED_MESSAGES_ENABLED: false, UNOFFICIAL_ENABLED: false });
    for (const work of [() => look(anna, phone()), () => service.start(anna, start(phone())), () => service.people(anna, 'hannah'), () => service.options(anna)]) {
      await expect(work()).rejects.toThrow(NotFoundException);
    }
    env.UNOFFICIAL_ENABLED = true;
    expect(await service.options(anna)).toEqual({ isKnown: true, numbers: [] });
    await expect(service.start(anna, start(phone()))).rejects.toThrow(NotFoundException);
    expect(sent).toHaveLength(0);
  });
});
