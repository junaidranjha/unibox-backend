import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PrismaClient, Role, type ApprovedMessage, type Conversation, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { SendApprovedDto, SendApprovedMessageDto } from 'src/approved-messages/approved-message.dto';
import { ApprovedMessagesService } from 'src/approved-messages/approved-messages.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { DailyLimitService } from 'src/approved-messages/daily-limit.service';
import { filledIn, toTemplate } from 'src/approved-messages/text';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { hiddenKey } from 'src/conversations/hidden-number';
import { joinPair } from 'src/conversations/joined-chats';
import { validation } from 'src/http-setup';
import { ApprovedSendingService } from 'src/messages/approved-sending.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { MessagesService, type FirstMessage, type FirstTo } from 'src/messages/messages.service';
import { AccountProcessor } from 'src/webhooks/account.processor';
import { splitByKind } from 'src/webhooks/cloud-events';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const TEXT = 'Hello [First name], your visit is on [Date]. See you, [First name].';

databaseSuite('sending approved messages', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up' };
  const realtime = {
    emitMessageCreated: jest.fn(), emitMessageUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitConversationUpdated: jest.fn(), emitConversationRemoved: jest.fn(),
    emitApprovedUpdated: jest.fn(), emitNumberUpdated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]),
  };
  let db: PrismaClient;
  let chats: ConversationsService;
  let messages: MessagesService;
  let approved: ApprovedSendingService;
  let list: ApprovedMessagesService;
  let sync: ApprovedSyncService;
  let live: WebhookProcessor;
  let account: AccountProcessor;
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let desk: WhatsAppNumber;
  let chat: Conversation;
  let reminder: ApprovedMessage;
  let sent: Array<{ address: string; body: Record<string, any>; id: string }>;

  const person = async (organizationId: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `p${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `${role} ${serial}`, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async () => person((await db.organization.create({ data: { name: 'Example Shop', slug: `s${++serial}` } })).id, Role.OWNER);
  const addNumber = async (organizationId = owner.organizationId, wabaId = String(++serial), more: object = {}) => {
    const token = `token-${++serial}`;
    const phoneNumberId = String(++serial);
    meta.onboard(wabaId, { id: phoneNumberId, display_phone_number: '+49 30 0000001' });
    meta.tokens.set(token, wabaId);
    await db.approvedAccount.createMany({ data: { organizationId, wabaId, nextReadAt: new Date(Date.now() + DAY), businessId: '900' }, skipDuplicates: true });
    return db.whatsAppNumber.create({
      data: { organizationId, wabaId, phoneNumberId, displayPhone: '+49300000001', displayName: 'Bookings', accessToken: token, metaLink: 'RECEIVING', ...more },
    });
  };
  /** An approved message, here and at Meta. */
  const make = async (more: Partial<Prisma.ApprovedMessageUncheckedCreateInput> = {}, number = desk): Promise<ApprovedMessage> => {
    const [n, text, category] = [++serial, more.text ?? TEXT, more.category ?? 'UTILITY'];
    const isAd = category === 'MARKETING';
    meta.templates.of(number.wabaId!).push({
      id: String(n), name: `m_${n}`, language: 'en', status: 'APPROVED', category, rejected_reason: 'NONE',
      components: [{ type: 'BODY', text: toTemplate(text, {}).text }],
    });
    return db.approvedMessage.create({
      data: {
        organizationId: number.organizationId, wabaId: number.wabaId!, name: `Message ${n}`, language: 'en', text, category, askedCategory: category,
        examples: {}, status: 'APPROVED', metaName: `m_${n}`, metaId: String(n), sentAt: ago(DAY), ...(isAd && { adAllowedAt: ago(DAY) }), ...more,
      },
    });
  };
  /** Somebody who last wrote two days ago, or never. */
  const customer = async ({ waId = `4930${++serial}`, wrote = ago(2 * DAY) as Date | null, number = desk, ...more }: { waId?: string; wrote?: Date | null; number?: WhatsAppNumber } & Partial<Prisma.ConversationUncheckedCreateInput> = {}) => {
    const { organizationId } = number;
    const contact = await db.contact.create({ data: { organizationId, waId, name: 'Hannah' } });
    const conv = await db.conversation.create({ data: { organizationId, whatsappNumberId: number.id, contactId: contact.id, customerWroteAt: wrote, ...more } });
    if (wrote) await db.message.create({ data: { organizationId, conversationId: conv.id, direction: 'INBOUND', text: 'Hi', status: 'DELIVERED', createdAt: wrote } });
    return conv;
  };
  const VALUES = { 'First name': 'Hannah', Date: '3 May' };
  const ask = (m = reminder, more: Partial<SendApprovedDto> = {}): SendApprovedDto => ({
    approvedMessageId: m.id, values: VALUES, text: filledIn(m.text, VALUES), isAdvertising: m.category === 'MARKETING', clientId: `c${++serial}`, ...more,
  });
  const send = (m = reminder, more: Partial<SendApprovedDto> = {}, conv = chat, user = owner) => messages.sendApproved(user, conv.id, ask(m, more));
  const offers = async (conv = chat, user = owner) => approved.forChat(user, conv.id);
  const stored = () => db.message.count({ where: { direction: 'OUTBOUND' } });
  /** Refused with these words, and neither stored nor sent. */
  const refuses = async (attempt: Promise<unknown>, words: string | RegExp, code?: string) => {
    const before = [await stored(), sent.length];
    const err = await attempt.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toMatch(words);
    if (code) expect((err as ConflictException).getResponse()).toMatchObject({ code, statusCode: 409 });
    expect([await stored(), sent.length]).toEqual(before);
  };
  const event = (field: string, value: object, wabaId = desk.wabaId!, time = Math.floor(Date.now() / 1000)) => {
    const [part] = splitByKind({ source: 'META', kind: 'meta', payload: { object: 'whatsapp_business_account', entry: [{ id: wabaId, time, changes: [{ field, value }] }] } } as never);
    return account.process({ data: part!.data, attemptsMade: 0, opts: {} } as never);
  };
  const status = (value: object, number = desk) =>
    live.process({
      data: { kind: 'meta', source: 'META', receivedAt: new Date().toISOString(), payload: { object: 'whatsapp_business_account', entry: [{ id: number.wabaId, changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: number.phoneNumberId }, statuses: [{ timestamp: String(Math.floor(Date.now() / 1000)), ...value }],
      } }] }] } },
      attemptsMade: 0, opts: {},
    } as never);
  const failed = (id: string, code: number, number = desk) => status({ id, status: 'failed', errors: [{ code }] }, number);
  const row = () => db.approvedAccount.findUniqueOrThrow({ where: { organizationId_wabaId: { organizationId: owner.organizationId, wabaId: desk.wabaId! } } });
  const limitTo = (perDay: number, readAt = new Date()) => db.approvedAccount.updateMany({ data: { dailyLimit: perDay, limitReadAt: readAt } });

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    env.META_GRAPH_API_URL = await meta.start();
    meta.onSend = (phone, body, id) => sent.push({ address: meta.calls.filter((c) => c.includes(phone)).at(-1)!.split('/').at(-1)!, body, id });
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    const whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never, config);
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    sync = new ApprovedSyncService(config, db as never, whatsapp, credentials, numbers, realtime as never);
    const limit = new DailyLimitService(db as never, sync);
    list = new ApprovedMessagesService(db as never, whatsapp, sync, limit);
    approved = new ApprovedSendingService(db as never, chats, sync, limit, list, config);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, approved, sync);
    live = new WebhookProcessor(
      db as never, chats, new AssignmentsService(db as never, chats, realtime as never), realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, { isUnwanted: () => false } as never, numbers, blocks,
      { customerWrote: () => Promise.resolve() } as never, { customerWrote: () => Promise.resolve() } as never,
      new FreeRepliesService(db as never, realtime as never), sync, none,
    );
    account = new AccountProcessor(db as never, { handleAccountEvent: jest.fn().mockResolvedValue(true) } as never, { handleAccountEvent: jest.fn() } as never, none, sync);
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
    Object.assign(env, { APPROVED_MESSAGES_ENABLED: true, HIDDEN_NUMBERS_ENABLED: true });
    Object.assign(meta, { calls: [], broken: null, tier: 'TIER_250', businessId: '900', onRequest: null, waIds: new Map() });
    sent = [];
    await db.organization.deleteMany();
    owner = await workspace();
    desk = await addNumber();
    chat = await customer();
    reminder = await make();
  });

  describe('going out', () => {
    it('sends Meta the name and one value for each blank, and keeps what the customer got', async () => {
      await db.conversation.update({ where: { id: chat.id }, data: { waitingSince: ago(2 * DAY), unreadCount: 1 } });
      const dto = await send();
      expect(dto).toMatchObject({
        status: 'SENT', text: 'Hello Hannah, your visit is on 3 May. See you, Hannah.',
        approved: { id: reminder.id, values: VALUES, isAdvertising: false },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        address: 'messages',
        body: {
          type: 'template', recipient_type: 'individual',
          template: {
            name: reminder.metaName, language: { code: 'en' },
            components: [{ type: 'body', parameters: ['Hannah', '3 May', 'Hannah'].map((text) => ({ type: 'text', text })) }],
          },
        },
      });
      expect(await db.conversation.findUnique({ where: { id: chat.id } })).toMatchObject({ waitingSince: null, unreadCount: 0, lastMessagePreview: dto.text });
      expect((await offers()).sentAt).toEqual(dto.createdAt);
    });

    it('sends advertising to the address Meta has for it', async () => {
      const ad = await make({ category: 'MARKETING' });
      expect(await send(ad)).toMatchObject({ status: 'SENT', approved: { isAdvertising: true } });
      expect(sent[0]!.address).toBe('marketing_messages');
    });

    it('puts everything in a blank on one line', async () => {
      const values = { 'First name': '  Hannah \n', Date: '3\tMay\r\n\0 2027' };
      const text = 'Hello Hannah, your visit is on 3 May 2027. See you, Hannah.';
      expect(await send(reminder, { values, text })).toMatchObject({ status: 'SENT', text, approved: { values: { 'First name': 'Hannah', Date: '3 May 2027' } } });
    });

    it('sends one without blanks', async () => {
      const plain = await make({ text: 'We are open again.' });
      expect((await send(plain, { values: {} })).status).toBe('SENT');
      expect(sent[0]!.body.template.components).toBeUndefined();
    });

    it('does not go out twice when the answer to the browser got lost', async () => {
      const dto = ask();
      const first = await messages.sendApproved(owner, chat.id, dto);
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { status: 'PAUSED' } });
      expect(await messages.sendApproved(owner, chat.id, dto)).toMatchObject({ id: first.id, status: 'SENT' });
      expect(sent).toHaveLength(1);
    });

    it('is still known as sent when the number is off by then', async () => {
      const dto = ask();
      const first = await messages.sendApproved(owner, chat.id, dto);
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { isActive: false } });
      expect(await messages.sendApproved(owner, chat.id, dto)).toMatchObject({ id: first.id, status: 'SENT' });
      await expect(send(reminder, { afterId: first.id })).rejects.toThrow('Bookings is turned off, so nothing was sent.');
      expect(sent).toHaveLength(1);
    });

    it('asks for a look at the one before, also when the request names none', async () => {
      const { id } = await send();
      await refuses(send(), 'just got another approved message', 'APPROVED_CHANGED');
      await expect(send()).rejects.toMatchObject({ response: { sentId: id } });
      expect((await send(reminder, { afterId: id })).status).toBe('SENT');
    });

    it('does not follow another one that whoever sends it has not seen', async () => {
      const second = await make({ text: 'We are open again.' });
      const both = await Promise.allSettled([send(reminder, { afterId: null }), send(second, { afterId: null, values: {}, text: second.text })]);
      expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(sent).toHaveLength(1);
      const { sentId } = await offers();
      const { id } = (both.find((b) => b.status === 'fulfilled') as PromiseFulfilledResult<{ id: string }>).value;
      expect(sentId).toBe(id);
      await refuses(send(reminder, { afterId: null }), 'just got another approved message', 'APPROVED_CHANGED');
      const dto = ask(reminder, { afterId: sentId });
      const twice = await Promise.all([messages.sendApproved(owner, chat.id, dto), messages.sendApproved(owner, chat.id, dto)]);
      expect(twice[0]!.id).toBe(twice[1]!.id);
      expect(sent).toHaveLength(2);
      // One that did not go out is no reason to wait.
      await db.message.updateMany({ where: { conversationId: chat.id, direction: 'OUTBOUND' }, data: { status: 'FAILED' } });
      expect(await offers()).toMatchObject({ sentId: null, sentAt: null });
      expect((await send(reminder, { afterId: null })).status).toBe('SENT');
    });

    describe('while the chat is joined to another one', () => {
      let gone: Conversation;
      const join = () => joinPair(db, owner.organizationId, [chat.id, gone.id]);
      /** The two are joined just before this step. */
      const joinBefore = (what: 'check' | 'store') => {
        if (what === 'check') {
          const real = approved.check.bind(approved);
          return jest.spyOn(approved, 'check').mockImplementationOnce(async (...a) => { await join(); return real(...a); });
        }
        const real = chats.recordOutboundPlaceholder.bind(chats);
        return jest.spyOn(chats, 'recordOutboundPlaceholder').mockImplementationOnce(async (...a) => { await join(); return real(...a); });
      };
      const joined = { status: 409, response: { code: 'CHAT_JOINED' } }; // the page asks again by itself
      beforeEach(async () => {
        gone = await customer({ waId: hiddenKey('DE.77'), customerUserId: 'DE.77' });
      });

      it.each(['check', 'store'] as const)('goes out once, in the chat that stays (joined before the %s)', async (what) => {
        const dto = ask(reminder, { afterId: null });
        const spy = joinBefore(what);
        await expect(messages.sendApproved(owner, gone.id, dto)).rejects.toMatchObject(joined);
        spy.mockRestore();
        expect(sent).toHaveLength(0);
        const both = await Promise.all([messages.sendApproved(owner, gone.id, dto), messages.sendApproved(owner, chat.id, dto)]);
        expect(both.map((m) => [m.id, m.conversationId])).toEqual([[both[0].id, chat.id], [both[0].id, chat.id]]);
        expect(sent).toHaveLength(1);
      });

      it.each(['check', 'store'] as const)('does not go out again when the first answer was lost (joined before the %s)', async (what) => {
        const dto = ask(reminder, { afterId: null });
        const first = await messages.sendApproved(owner, gone.id, dto);
        // As it was read before the first one was stored, or found nothing because that one has just moved.
        const find = jest.spyOn(db.message, 'findUnique').mockResolvedValueOnce(null);
        const spy = joinBefore(what);
        if (what === 'check') await db.approvedMessage.update({ where: { id: reminder.id }, data: { status: 'PAUSED' } });
        await expect(messages.sendApproved(owner, gone.id, dto)).rejects.toMatchObject(joined);
        spy.mockRestore();
        find.mockRestore();
        expect(await messages.sendApproved(owner, gone.id, dto)).toMatchObject({ id: first.id, conversationId: chat.id, status: 'SENT' });
        expect(sent).toHaveLength(1);
      });

      it('does not follow one that the other chat has just got', async () => {
        await send(reminder, { afterId: null });
        const dto = ask(reminder, { afterId: null });
        const spy = joinBefore('store');
        await expect(messages.sendApproved(owner, gone.id, dto)).rejects.toMatchObject(joined);
        spy.mockRestore();
        await refuses(messages.sendApproved(owner, gone.id, dto), 'just got another approved message', 'APPROVED_CHANGED');
        expect(sent).toHaveLength(1);
      });

      it('goes out once when they are joined while Meta has it', async () => {
        const dto = ask(reminder, { afterId: null });
        meta.onRequest = async () => { meta.onRequest = null; await join(); };
        expect(await messages.sendApproved(owner, gone.id, dto)).toMatchObject({ status: 'SENT', conversationId: chat.id });
        expect(await messages.sendApproved(owner, gone.id, dto)).toMatchObject({ status: 'SENT', conversationId: chat.id });
        expect(sent).toHaveLength(1);
      });
    });

    it('goes out once when the browser asks twice at the same moment', async () => {
      const dto = ask();
      const both = await Promise.all([messages.sendApproved(owner, chat.id, dto), messages.sendApproved(owner, chat.id, dto)]);
      expect(both[0]!.id).toBe(both[1]!.id);
      expect(sent).toHaveLength(1);
    });
  });

  describe('who may', () => {
    it('is everybody who can see the chat, and nobody else', async () => {
      const agent = await person(owner.organizationId, Role.AGENT);
      await expect(send(reminder, {}, chat, agent)).rejects.toThrow('No access');
      await expect(offers(chat, agent)).rejects.toThrow('No access');
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: agent.userId } });
      expect((await offers(chat, agent)).messages).toHaveLength(1);
      expect((await send(reminder, {}, chat, agent)).status).toBe('SENT');
      const stranger = await workspace();
      await expect(send(reminder, {}, chat, stranger)).rejects.toThrow(NotFoundException);
      await expect(offers(chat, stranger)).rejects.toThrow(NotFoundException);
      expect(sent).toHaveLength(1);
    });

    it('does not reach messages of another workspace on the same Meta account, or of another account', async () => {
      const other = await workspace();
      const theirs = await make({}, await addNumber(other.organizationId, desk.wabaId!));
      const elsewhere = await make({}, await addNumber());
      for (const m of [theirs, elsewhere]) await refuses(send(m), 'cannot be used here', 'APPROVED_CHANGED');
      expect((await offers()).messages.map((m) => m.id)).toEqual([reminder.id]);
    });

    it('is nobody while approved messages are switched off', async () => {
      env.APPROVED_MESSAGES_ENABLED = false;
      await expect(send()).rejects.toThrow(NotFoundException);
      expect(await offers()).toMatchObject({ messages: [], hasAny: false });
    });

    it('is nobody on a number through 360dialog, or one that is off or not connected', async () => {
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { provider: 'THREESIXTYDIALOG' } });
      await refuses(send(), 'cannot send approved messages');
      expect((await offers()).messages).toEqual([]);
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { provider: 'META', isActive: false } });
      await expect(send()).rejects.toThrow('turned off');
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { isActive: true, isConnected: false } });
      await expect(send()).rejects.toThrow('not connected');
      expect(sent).toEqual([]);
    });
  });

  describe('what the person saw is out of date', () => {
    it.each([
      ['paused', { status: 'PAUSED' }],
      ['switched off', { status: 'DISABLED' }],
      ['refused', { status: 'REFUSED' }],
      ['not allowed as advertising yet', { category: 'MARKETING' }],
      ['advertising from a moment ago, without an event', { comingCategory: 'MARKETING', comingAt: ago(1000) }],
    ] as const)('refuses one that is %s', async (_, change) => {
      await db.approvedMessage.update({ where: { id: reminder.id }, data: change });
      await refuses(send(), 'cannot be used here', 'APPROVED_CHANGED');
      expect((await offers()).messages).toEqual([]);
    });

    it('never charges for advertising when nobody was told, and says when it costs less', async () => {
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { category: 'MARKETING', adAllowedAt: new Date() } });
      await refuses(send(), 'costs more, as advertising', 'APPROVED_CHANGED');
      expect((await offers()).messages[0]).toMatchObject({ isAdvertising: true });
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { category: 'UTILITY' } });
      await refuses(send(reminder, { isAdvertising: true }), 'no longer counts as advertising', 'APPROVED_CHANGED');
    });

    it('refuses other words, and a message that was deleted', async () => {
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { text: 'Hello [First name], your visit on [Date] is cancelled.' } });
      await refuses(send(), 'words of this message have changed', 'APPROVED_CHANGED');
      await db.approvedMessage.delete({ where: { id: reminder.id } });
      await refuses(send(), 'cannot be used here', 'APPROVED_CHANGED');
    });

    it('refuses an open blank and one that is too long', async () => {
      await refuses(send(reminder, { values: { 'First name': 'Hannah', Date: ' \n ' } }), 'Fill in “Date” first');
      await refuses(send(reminder, { values: { 'First name': 'Hannah', Date: { a: 1 } } }), 'Fill in “Date” first');
      await refuses(send(reminder, { values: { ...VALUES, Date: 'x'.repeat(201) } }), '200 characters');
    });

    it('refuses once the customer has written', async () => {
      await db.conversation.update({ where: { id: chat.id }, data: { customerWroteAt: new Date() } });
      await refuses(send(), 'has just written', 'CUSTOMER_WROTE');
    });
  });

  describe('for this customer', () => {
    it('offers the first messages only to people who never wrote', async () => {
      const first = await make({ purpose: 'FIRST_MESSAGE', category: 'MARKETING' });
      const askedUs = await make({ purpose: 'ASKED_US' });
      const stranger = await customer({ wrote: null });
      expect((await offers(stranger)).messages.map((m) => m.id).sort()).toEqual([reminder.id, first.id, askedUs.id].sort());
      expect((await offers()).messages.map((m) => m.id)).toEqual([reminder.id]);
      for (const m of [first, askedUs]) await refuses(send(m), 'cannot be used here');
      expect((await send(first, { agreed: true }, stranger)).status).toBe('SENT');
    });

    it('asks for a number only who hides it, and only once', async () => {
      const question = await make({ purpose: 'ASK_NUMBER', text: 'Hello [First name], could you share your number? Then we can call you.' });
      const more = { values: { 'First name': 'Hannah' }, text: 'Hello Hannah, could you share your number? Then we can call you.' };
      expect((await offers()).messages.map((m) => m.id)).toEqual([reminder.id]);
      await refuses(send(question, more), 'cannot be used here');
      const hidden = await customer({ waId: hiddenKey('DE.1'), customerUserId: 'DE.1' });
      env.HIDDEN_NUMBERS_ENABLED = false;
      await refuses(send(question, more, hidden), 'cannot be used here');
      env.HIDDEN_NUMBERS_ENABLED = true;
      const both = await Promise.allSettled([send(question, more, hidden), send(question, more, hidden)]);
      expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatchObject({ recipient: 'DE.1' });
      expect((await db.conversation.findUniqueOrThrow({ where: { id: hidden.id } })).numberAskedAt).not.toBeNull();
      expect((await offers(hidden)).messages.map((m) => m.id)).toEqual([reminder.id]);
    });

    it('sends no advertising to the United States, but does to Canada', async () => {
      const ad = await make({ category: 'MARKETING' });
      const blockOf = async (conv: Conversation) => (await offers(conv)).messages.find((m) => m.id === ad.id)!.block;
      for (const us of [await customer({ waId: '12025550123' }), await customer({ waId: hiddenKey('US.7'), customerUserId: 'US.7' })]) {
        expect(await blockOf(us)).toBe('US');
        await refuses(send(ad, {}, us), 'United States');
        expect((await send(reminder, {}, us)).status).toBe('SENT');
      }
      const canada = await customer({ waId: '14165550123', customerUserId: 'CA.8' });
      expect(await blockOf(canada)).toBeNull();
      expect((await send(ad, {}, canada)).status).toBe('SENT');
    });

    it.each([131049, 131066])('waits a day after WhatsApp held back advertising (%d), with any number', async (code) => {
      const ad = await make({ category: 'MARKETING' });
      const first = await send(ad);
      await failed(sent[0]!.id, code);
      const stopped = await db.message.findUniqueOrThrow({ where: { id: first.id } });
      expect(stopped).toMatchObject({ status: 'FAILED', canRetry: false });
      expect(stopped.errorMessage).toMatch('Wait at least 24 hours');
      await refuses(send(ad), 'held back advertising');
      await expect(messages.retry(owner, chat.id, first.id)).rejects.toThrow('cannot be sent again');
      const second = await addNumber(owner.organizationId, desk.wabaId!);
      const elsewhere = await db.conversation.create({ data: { organizationId: owner.organizationId, whatsappNumberId: second.id, contactId: chat.contactId, customerWroteAt: ago(2 * DAY) } });
      await refuses(send(ad, {}, elsewhere), 'held back advertising');
      expect((await offers(elsewhere)).messages.map((m) => m.block).sort()).toEqual(['TOO_SOON', null]);
      const { id: afterId } = await send(reminder);
      expect((await send(ad, {}, await customer())).status).toBe('SENT');
      await db.message.update({ where: { id: first.id }, data: { adRefusedAt: ago(DAY + 1000) } });
      expect((await send(ad, { afterId })).status).toBe('SENT');
    });

    it('remembers it too when Meta refuses at once', async () => {
      const ad = await make({ category: 'MARKETING' });
      meta.broken = { path: 'marketing_messages', status: 400, code: 131049 };
      expect(await send(ad)).toMatchObject({ status: 'FAILED', canRetry: false });
      meta.broken = null;
      await refuses(send(ad), 'held back advertising');
    });
  });

  describe('trying again', () => {
    const fail = async (code = 131042) => {
      meta.broken = { path: `${desk.phoneNumberId}/messages`, status: 400, code };
      const { id } = await send();
      meta.broken = null;
      return id;
    };

    it('sends the same approved message once more', async () => {
      const id = await fail();
      const both = await Promise.allSettled([messages.retry(owner, chat.id, id), messages.retry(owner, chat.id, id)]);
      expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(sent.map((s) => s.body.template.name)).toEqual([reminder.metaName]);
      expect(await db.message.findUnique({ where: { id } })).toMatchObject({ status: 'SENT', approvedMessageId: reminder.id });
    });

    it('goes out alone when a colleague sends another one at the same moment', async () => {
      for (let i = 0; i < 6; i++) {
        chat = await customer();
        const id = await fail();
        sent = [];
        const both = await Promise.allSettled([send(reminder, { afterId: null }), messages.retry(owner, chat.id, id)]);
        expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(sent).toHaveLength(1);
      }
    });

    it('goes out alone when another failed one is tried again at the same moment', async () => {
      for (let i = 0; i < 6; i++) {
        chat = await customer();
        const [a, b] = [await fail(), await fail()];
        sent = [];
        const both = await Promise.allSettled([messages.retry(owner, chat.id, a), messages.retry(owner, chat.id, b)]);
        expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(sent).toHaveLength(1);
      }
    });

    it('does not follow a newer one, and stays as it is', async () => {
      const id = await fail();
      const newer = await send();
      await refuses(messages.retry(owner, chat.id, id), 'just got another approved message', 'APPROVED_CHANGED');
      await expect(messages.retry(owner, chat.id, id)).rejects.toMatchObject({ response: { sentId: newer.id } });
      expect(await db.message.findUnique({ where: { id } })).toMatchObject({ status: 'FAILED', canRetry: true });
      // One that did not go out, or that was answered, is no reason to wait.
      await db.message.update({ where: { id: newer.id }, data: { status: 'FAILED' } });
      expect((await messages.retry(owner, chat.id, id)).status).toBe('SENT');
    });

    it('follows the one that was there before it', async () => {
      const { id: afterId } = await send();
      meta.broken = { path: `${desk.phoneNumberId}/messages`, status: 400, code: 131042 };
      const { id } = await send(reminder, { afterId });
      meta.broken = null;
      expect((await messages.retry(owner, chat.id, id)).status).toBe('SENT');
    });

    it('does not follow an older one that came with a joined chat', async () => {
      const other = await customer({ waId: hiddenKey('DE.78'), customerUserId: 'DE.78' });
      await send(reminder, { afterId: null }, other);
      const id = await fail();
      await joinPair(db, owner.organizationId, [chat.id, other.id]);
      const { conversationId } = await db.message.findUniqueOrThrow({ where: { id } });
      await refuses(messages.retry(owner, conversationId, id), 'just got another approved message', 'APPROVED_CHANGED');
      expect(sent).toHaveLength(1);
    });

    it('says that the chat has changed when it was joined at this moment', async () => {
      const gone = await customer({ waId: hiddenKey('DE.79'), customerUserId: 'DE.79' });
      meta.broken = { path: `${desk.phoneNumberId}/messages`, status: 400, code: 131042 };
      const { id } = await send(reminder, { afterId: null }, gone);
      meta.broken = null;
      const real = chats.claimForRetry.bind(chats);
      jest.spyOn(chats, 'claimForRetry').mockImplementationOnce(async (...a) => { await joinPair(db, owner.organizationId, [chat.id, gone.id]); return real(...a); });
      await expect(messages.retry(owner, gone.id, id)).rejects.toMatchObject({ response: { code: 'CHAT_JOINED' } });
      expect((await messages.retry(owner, gone.id, id)).status).toBe('SENT');
      expect(sent).toHaveLength(1);
    });

    it('never goes out as an ordinary message', async () => {
      const id = await fail();
      await db.message.update({ where: { id }, data: { status: 'PENDING', canRetry: false } });
      // The first attempt fails while a second one is on its way through here.
      const real = chats.claimForRetry.bind(chats);
      const spy = jest.spyOn(chats, 'claimForRetry').mockImplementationOnce(async (...a) => {
        await db.message.update({ where: { id }, data: { status: 'FAILED', canRetry: true } });
        return real(...a);
      });
      await refuses(messages.retry(owner, chat.id, id), 'may already be on its way');
      spy.mockRestore();
    });

    it('checks everything again before it costs anything', async () => {
      const id = await fail();
      const again = () => messages.retry(owner, chat.id, id);
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { status: 'PAUSED' } });
      await refuses(again(), 'cannot be used here');
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { status: 'APPROVED', category: 'MARKETING', adAllowedAt: new Date() } });
      await refuses(again(), 'costs more');
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { category: 'UTILITY', text: 'Hello [First name], on [Date] we are closed.' } });
      await refuses(again(), 'words of this message have changed');
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { text: TEXT } });
      await db.conversation.update({ where: { id: chat.id }, data: { customerWroteAt: new Date() } });
      await refuses(again(), 'has just written');
      expect(await db.message.findUnique({ where: { id } })).toMatchObject({ status: 'FAILED', canRetry: true });
      await db.conversation.update({ where: { id: chat.id }, data: { customerWroteAt: ago(2 * DAY) } });
      expect((await again()).status).toBe('SENT');
    });

    it('still refuses an ordinary message once the 24 hours are over', async () => {
      const m = await db.message.create({ data: { organizationId: owner.organizationId, conversationId: chat.id, direction: 'OUTBOUND', text: 'Hi', status: 'FAILED', canRetry: true } });
      await expect(messages.retry(owner, chat.id, m.id)).rejects.toThrow('within 24 hours');
      expect(sent).toEqual([]);
    });

    it.each([131055, 132001, 132015, 132016])('asks Meta for the state when it refuses because ours is out of date (%d)', async (code) => {
      const id = await fail(code);
      // Trying the same one again helps only where Meta moved it to the other price.
      expect((await db.message.findUniqueOrThrow({ where: { id } })).canRetry).toBe(code === 131055);
      expect((await row()).nextReadAt.getTime()).toBeLessThanOrEqual(Date.now());
      await db.approvedAccount.updateMany({ data: { nextReadAt: new Date(Date.now() + DAY) } });
      await send();
      await failed(sent[0]!.id, code);
      expect((await row()).nextReadAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('says what helps when Meta wants its terms for advertising accepted first', async () => {
      const ad = await make({ category: 'MARKETING' });
      meta.broken = { path: `${desk.phoneNumberId}/marketing_messages`, status: 400, code: 131063 };
      const refusedAd = await send(ad);
      const words = expect.stringContaining('accepts its terms for advertising');
      expect(refusedAd).toMatchObject({ status: 'FAILED', canRetry: true, errorMessage: words });
      meta.broken = null;
      await send(ad);
      await failed(sent[0]!.id, 131063);
      expect(await db.message.findFirst({ where: { waMessageId: sent[0]!.id } })).toMatchObject({ status: 'FAILED', canRetry: true, errorMessage: words });
      // An ordinary one: there it means that Meta counts it as advertising by now.
      chat = await customer();
      expect(await db.message.findUnique({ where: { id: await fail(131063) } })).toMatchObject({ errorMessage: expect.stringContaining('now counts this message as advertising') });
    });

    it.each([['marketing', true], ['marketing_lite', true], ['utility', false]])('reads its state again when Meta charged for %s', async (category, isRead) => {
      await send();
      await status({ id: sent[0]!.id, status: 'delivered', pricing: { billable: true, category, type: 'regular' } });
      expect((await row()).nextReadAt.getTime() <= Date.now()).toBe(isRead);
      const ad = await make({ category: 'MARKETING' });
      await db.approvedAccount.updateMany({ data: { nextReadAt: new Date(Date.now() + DAY) } });
      chat = await customer();
      await send(ad);
      await status({ id: sent[1]!.id, status: 'delivered', pricing: { billable: true, category, type: 'regular' } });
      expect((await row()).nextReadAt.getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('somebody who never wrote in this chat', () => {
    const notes = () => db.contactPermission.findMany();
    const agreed = { agreed: true };
    beforeEach(async () => {
      chat = await customer({ wrote: null });
    });

    it('gets one only after somebody said that they agreed, which is stored with it', async () => {
      expect((await offers()).needsPermission).toBe(true);
      for (const more of [{}, { agreed: false }]) await refuses(send(reminder, more), 'Say first that they agreed', 'NOT_AGREED');
      expect(await notes()).toEqual([]);
      const message = await send(reminder, agreed);
      expect(message.status).toBe('SENT');
      expect(await notes()).toMatchObject([{ organizationId: owner.organizationId, contactId: chat.contactId, whatsappNumberId: desk.id, userId: owner.userId }]);
      // It is there now. The next one asks nothing and stores nothing.
      expect((await offers()).needsPermission).toBe(false);
      expect((await send(reminder, { ...agreed, afterId: message.id })).status).toBe('SENT');
      expect(await notes()).toHaveLength(1);
    });

    it.each(['true', 1, 'yes'])('does not take %j for a yes', async (value) => {
      await expect(validation().transform({ ...ask(), agreed: value }, { type: 'body', metatype: SendApprovedDto })).rejects.toMatchObject({ status: 400 });
    });

    it('has it noted once when it is pressed twice', async () => {
      const same = ask(reminder, agreed);
      const both = await Promise.all([1, 2].map(() => messages.sendApproved(owner, chat.id, same)));
      expect([new Set(both.map((m) => m.id)).size, sent.length, (await notes()).length]).toEqual([1, 1, 1]);
    });

    it('is asked for again on another number, and nowhere when they wrote', async () => {
      await send(reminder, agreed);
      const second = await addNumber();
      const other = await db.conversation.create({ data: { organizationId: owner.organizationId, whatsappNumberId: second.id, contactId: chat.contactId } });
      const m = await make({}, second);
      expect((await offers(other)).needsPermission).toBe(true);
      await refuses(send(m, {}, other), 'Say first that they agreed', 'NOT_AGREED');
      await db.conversation.update({ where: { id: other.id }, data: { customerWroteAt: ago(2 * DAY) } });
      expect((await offers(other)).needsPermission).toBe(false);
      expect((await send(m, {}, other)).status).toBe('SENT');
      expect(await notes()).toHaveLength(1);
    });

    it('did write when the older messages of the phone say so, but not with a notice of WhatsApp', async () => {
      const data = { organizationId: owner.organizationId, conversationId: chat.id, direction: 'INBOUND', status: 'DELIVERED' } as const;
      await db.message.create({ data: { ...data, type: 'SYSTEM', metadata: { type: 'system' } } });
      expect((await offers()).needsPermission).toBe(true);
      await db.message.create({ data: { ...data, text: 'Hello', createdAt: ago(60 * DAY) } });
      expect((await offers()).needsPermission).toBe(false);
      expect((await send()).status).toBe('SENT');
    });

    it('can be tried again with what was noted the first time, and not without', async () => {
      meta.broken = { path: `${desk.phoneNumberId}/messages`, status: 400, code: 131042 };
      const { id, status } = await send(reminder, agreed);
      expect(status).toBe('FAILED');
      meta.broken = null;
      const [noted] = await notes();
      await db.contactPermission.deleteMany();
      await refuses(messages.retry(owner, chat.id, id), 'Say first that they agreed', 'NOT_AGREED');
      await db.contactPermission.create({ data: noted! });
      expect(await messages.retry(owner, chat.id, id)).toMatchObject({ id, status: 'SENT' });
      expect(await notes()).toHaveLength(1);
    });

    it('is not written to first through the other door either', async () => {
      const to = { waId: `49${++serial}` };
      const first = await make({ purpose: 'FIRST_MESSAGE' });
      await expect(messages.startChat(owner, desk.id, to, ask(first), async () => undefined)).rejects.toMatchObject({ response: { code: 'NOT_AGREED' } });
      expect([sent.length, await db.contact.count({ where: to })]).toEqual([0, 0]);
    });
  });

  describe('writing first', () => {
    let first: ApprovedMessage;
    const note = async (tx: Prisma.TransactionClient, { conversationId, contactId }: { conversationId: string; contactId: string }) => {
      const { organizationId, whatsappNumberId } = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId } });
      return tx.contactPermission.create({ data: { organizationId, contactId, whatsappNumberId, userId: owner.userId } });
    };
    const alongside = jest.fn(note);
    const waId = () => `49${++serial}`;
    const start = (to: FirstTo, { user = owner, number = desk, message = {} as FirstMessage | object, m = first } = {}) =>
      messages.startChat(user, number.id, to, { ...ask(m), ...message }, alongside);
    const everything = async () => [await db.contact.count(), await db.conversation.count(), await db.message.count(), sent.length];
    const nothingFrom = async (attempt: () => Promise<unknown>, error: object) => {
      const before = await everything();
      const err = await attempt().then(() => null, (e: unknown) => e);
      expect(err).toMatchObject(error);
      expect(await everything()).toEqual(before);
    };
    const code = (what: string, more: object = {}) => ({ response: expect.objectContaining({ statusCode: 409, code: what, ...more }) });
    beforeEach(async () => {
      alongside.mockReset().mockImplementation(note);
      first = await make({ purpose: 'FIRST_MESSAGE', category: 'MARKETING' });
    });

    it('opens the chat for whoever writes, with the message and what belongs to it', async () => {
      const to = waId();
      const { conversationId, message } = await start({ waId: to, name: ' Nadia ' });
      expect(message).toMatchObject({ status: 'SENT', text: 'Hello Hannah, your visit is on 3 May. See you, Hannah.', approved: { id: first.id, isAdvertising: true } });
      const chat = await db.conversation.findUniqueOrThrow({ where: { id: conversationId }, include: { contact: true, assignment: true } });
      expect(chat).toMatchObject({ customerWroteAt: null, contact: { waId: to, name: 'Nadia' }, assignment: { userId: owner.userId, isNew: false, isAutomatic: false }, lastMessagePreview: message.text });
      expect(alongside).toHaveBeenCalledWith(expect.anything(), { conversationId, contactId: chat.contactId });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ address: 'marketing_messages', body: { to: `+${to}`, type: 'template' } });
      expect(realtime.emitConversationCreated).toHaveBeenCalledTimes(1);
    });

    it('goes out once when asked twice at the same moment, and again after the answer got lost', async () => {
      const to = { waId: waId() };
      const same = { ...ask(first) };
      const all = await Promise.all([1, 2, 3].map(() => start(to, { message: same })));
      all.push(await start(to, { message: same }));
      expect(new Set(all.map((a) => a.message.id)).size).toBe(1);
      expect(sent).toHaveLength(1);
      expect(await db.conversation.count({ where: { contact: to } })).toBe(1);
    });

    it('lets one of two people be first, and the other learns only what they may', async () => {
      const [ann, ben] = [await person(owner.organizationId, Role.AGENT), await person(owner.organizationId, Role.AGENT)];
      await db.numberAssignment.createMany({ data: [ann, ben].map((u) => ({ organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: u.userId })) });
      const to = { waId: waId() };
      const both = await Promise.allSettled([start(to, { user: ann }), start(to, { user: ben })]);
      expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = both.find((b) => b.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject(code('TEAMMATE_HAS_CHAT'));
      expect(JSON.stringify(lost.reason.getResponse())).not.toMatch(/conversationId/);
      expect(sent).toHaveLength(1);
      const { conversationId } = (both.find((b) => b.status === 'fulfilled') as PromiseFulfilledResult<{ conversationId: string }>).value;
      await nothingFrom(() => start(to), code('CHAT_EXISTS', { conversationId }));
    });

    it('leaves nothing behind when something cannot be stored or is refused before', async () => {
      const to = { waId: waId() };
      alongside.mockImplementation(async (tx: Prisma.TransactionClient) => {
        await tx.contact.create({ data: { organizationId: owner.organizationId, waId: waId() } }); // goes as well
        throw new Error('no');
      });
      await nothingFrom(() => start(to), { message: 'no' });
      alongside.mockReset().mockImplementation(note);
      await nothingFrom(() => start(to, { message: { isAdvertising: false } }), code('APPROVED_CHANGED'));
      await nothingFrom(() => start(to, { message: { text: 'Other words' } }), code('APPROVED_CHANGED'));
      await nothingFrom(() => start(to, { message: { values: { 'First name': 'Hannah' } } }), { message: 'Nothing was sent. Fill in “Date” first.' });
      await nothingFrom(() => start({ waId: '12025550123' }), { message: expect.stringContaining('United States') });
      await nothingFrom(() => start({ waId: '030 123' }), { message: expect.stringContaining('complete phone number') });
      await limitTo(0);
      await nothingFrom(() => start(to), code('DAILY_LIMIT'));
      await limitTo(-1);
      env.APPROVED_MESSAGES_ENABLED = false;
      await nothingFrom(() => start(to), { status: 404 });
    });

    it('keeps the chat with the failed message when Meta refuses, to try again there', async () => {
      meta.broken = { path: `${desk.phoneNumberId}/marketing_messages`, status: 400, code: 131042 };
      const { conversationId, message } = await start({ waId: waId() });
      expect(message).toMatchObject({ status: 'FAILED', canRetry: true });
      meta.broken = null;
      expect(await messages.retry(owner, conversationId, message.id)).toMatchObject({ id: message.id, status: 'SENT' });
      expect(sent).toHaveLength(1);
    });

    it('is for those who work on the number', async () => {
      const agent = await person(owner.organizationId, Role.AGENT);
      const to = { waId: waId() };
      await nothingFrom(() => start(to, { user: agent }), { status: 403 });
      await db.conversationAssignment.create({ data: { organizationId: owner.organizationId, conversationId: chat.id, userId: agent.userId } });
      await nothingFrom(() => start(to, { user: agent }), { status: 403 }); // one chat is not the number
      const stranger = await workspace();
      await nothingFrom(() => start(to, { user: stranger }), { status: 404 });
      const theirs = await addNumber(stranger.organizationId);
      await nothingFrom(() => start({ contactId: chat.contactId }, { user: stranger, number: theirs }), { status: 404 });
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: agent.userId } });
      expect((await start(to, { user: agent })).message.status).toBe('SENT');
    });

    it('needs an approved message on official numbers, and an owner or admin on QR numbers', async () => {
      const own = { text: 'Hello there', clientId: 'own1' };
      const startOwn = (number: WhatsAppNumber, user = owner) => messages.startChat(user, number.id, { waId: waId() }, own, alongside);
      await nothingFrom(() => startOwn(desk), { status: 400, message: expect.stringContaining('has approved') });
      const qr = await addNumber(owner.organizationId, undefined, { provider: 'UNOFFICIAL' });
      const agent = await person(owner.organizationId, Role.AGENT);
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: qr.id, userId: agent.userId } });
      await nothingFrom(() => startOwn(qr, agent), { status: 403, message: expect.stringContaining('Only owners and admins') });
      await nothingFrom(() => start({ waId: waId() }, { number: qr }), { message: expect.stringContaining('cannot send approved messages') });
    });

    it('writes to somebody known from another number, and to one who hides theirs only within the same Meta business', async () => {
      const second = await addNumber();
      const [open, hidden] = [await customer({ number: second }), await customer({ number: second, waId: hiddenKey('DE.5'), customerUserId: 'DE.5' })];
      expect((await start({ contactId: open.contactId })).conversationId).not.toBe(open.id);
      const { conversationId } = await start({ contactId: hidden.contactId });
      expect(sent.at(-1)!.body).toMatchObject({ recipient: 'DE.5' });
      expect(await db.conversation.findUnique({ where: { id: conversationId } })).toMatchObject({ contactId: hidden.contactId, customerUserId: 'DE.5' });
      const third = await addNumber();
      await db.approvedAccount.updateMany({ where: { wabaId: third.wabaId! }, data: { businessId: '901' } });
      const m = await make({}, third);
      await nothingFrom(() => start({ contactId: hidden.contactId }, { number: third, m }), { status: 409, message: expect.stringContaining('hides their phone number') });
    });

    it("finds the customer again under WhatsApp's own id", async () => {
      meta.waIds.set('525512345678', '5215512345678');
      const { conversationId } = await start({ waId: '525512345678' });
      const answered = await chats.upsertFromInbound({ organizationId: owner.organizationId, whatsappNumberId: desk.id, waId: '5215512345678' });
      expect(answered.conversation.id).toBe(conversationId);
      await nothingFrom(() => start({ waId: '525512345678' }), code('CHAT_EXISTS', { conversationId }));

      // Known from another number of ours: the new chat belongs to the same customer.
      const real = await customer({ number: await addNumber(), waId: '4477001' });
      meta.waIds.set('4477002222', '4477001');
      const other = await start({ waId: '4477002222' });
      expect(await db.conversation.findUnique({ where: { id: other.conversationId } })).toMatchObject({ contactId: real.contactId });
      expect(await db.contact.count({ where: { waId: '4477002222' } })).toBe(0);
    });

    describe.each([['Brazil', '5511987654321', '551187654321'], ['Mexico', '525512345678', '5215512345678'], ['Argentina', '541112345678', '5491112345678']])('with a number that is written in two ways (%s)', (_, typed, real) => {
      const chatsOf = () => db.conversation.count({ where: { contact: { waId: { in: [typed, real] } } } });
      const writes = (more: object = {}) => chats.upsertFromInbound({ organizationId: owner.organizationId, whatsappNumberId: desk.id, waId: real, profileName: 'Lu', ...more });

      it('goes out once when two people write to it at the same moment', async () => {
        const ann = await person(owner.organizationId, Role.ADMIN);
        meta.waIds.set(typed, real);
        const both = await Promise.allSettled([start({ waId: typed }, { user: ann }), start({ waId: real })]);
        expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(both.find((b) => b.status === 'rejected')).toMatchObject({ reason: code('CHAT_EXISTS') });
        expect([sent.length, await chatsOf(), await db.contact.count({ where: { waId: { in: [typed, real] } } })]).toEqual([1, 1, 1]);
      });

      it('goes out once when the same request comes again and is slower', async () => {
        meta.waIds.set(typed, real);
        const same = ask(first);
        const go = () => start({ waId: typed }, { message: same });
        const check = approved.checkFirst.bind(approved);
        // The second one looked for a chat before the first one was stored.
        let one: ReturnType<typeof go> | undefined;
        const spy = jest.spyOn(approved, 'checkFirst').mockImplementationOnce(async (...a) => { const v = await check(...a); one = go(); await one; return v; });
        const two = await go();
        spy.mockRestore();
        expect(two).toEqual(await one);
        expect([sent.length, await chatsOf()]).toEqual([1, 1]);
      });

      it('gets the answer in the same chat, also when Meta did not say how it writes the number', async () => {
        meta.broken = { path: `${desk.phoneNumberId}/marketing_messages`, status: 500 };
        const { conversationId } = await start({ waId: typed, name: 'Lucia' });
        meta.broken = null;
        const answers = await Promise.all([writes({ userId: 'XX.1' }), writes({ userId: 'XX.1' })]);
        expect(answers.map((a) => a.conversation.id)).toEqual([conversationId, conversationId]);
        expect(await db.conversation.findUnique({ where: { id: conversationId }, include: { contact: true } })).toMatchObject({ customerUserId: 'XX.1', contact: { waId: real, name: 'Lucia', profileName: 'Lu' } });
        expect(await chatsOf()).toBe(1);
      });

      it('gets the answer in the same chat when they are known from another number of ours', async () => {
        const known = await customer({ number: await addNumber(), waId: real });
        const typedOne = await customer({ waId: typed, wrote: null });
        const { conversation } = await writes();
        expect(conversation).toMatchObject({ id: typedOne.id, contactId: known.contactId });
        expect(await db.contact.count({ where: { waId: typed } })).toBe(0);
      });

      it('leaves two chats that both have something in them', async () => {
        const [a, b] = [await customer({ waId: typed }), await customer({ waId: real })];
        expect((await writes()).conversation.id).toBe(b.id);
        expect(await db.conversation.count({ where: { id: { in: [a.id, b.id] } } })).toBe(2);
      });
    });
  });

  describe("WhatsApp's daily limit", () => {
    it('counts each person once, over all numbers of the Meta business, and lets those written to today through', async () => {
      const second = await addNumber(); // another account of the same business
      const [ann, ben, eve] = [await customer({ number: second }), await customer(), await customer()];
      await limitTo(2);
      await send(await make({}, second), {}, ann);
      const { id } = await send(reminder, {}, ben);
      const { id: afterId } = await send(reminder, { afterId: id }, ben);
      await refuses(send(reminder, {}, eve), 'limit for today is reached', 'DAILY_LIMIT');
      expect(await offers(eve)).toMatchObject({ limitReached: true, sentAt: null });
      expect(await offers(ben)).toMatchObject({ limitReached: false, sentAt: expect.any(Date) });
      expect((await send(reminder, { afterId }, ben)).status).toBe('SENT');
      expect((await list.list(owner)).accounts.map((a) => a.limit)).toEqual([{ perDay: 2, used: 2 }, { perDay: 2, used: 2 }]);

      await db.message.updateMany({ where: { conversationId: ann.id }, data: { createdAt: ago(DAY + 1000) } });
      expect((await send(reminder, {}, eve)).status).toBe('SENT');
    });

    it('counts neither ordinary answers, nor what did not go out, nor another business', async () => {
      const other = await addNumber();
      await db.approvedAccount.updateMany({ where: { wabaId: other.wabaId! }, data: { businessId: '901' } });
      await limitTo(1);
      await send(await make({}, other), {}, await customer({ number: other }));
      meta.broken = { path: `${desk.phoneNumberId}/messages`, status: 400, code: 131042 };
      await send();
      meta.broken = null;
      const open = await customer({ wrote: new Date() });
      await messages.send(owner, open.id, { text: 'Hi', clientId: `c${++serial}` } as never);
      expect((await send(reminder, {}, await customer())).status).toBe('SENT');
      await refuses(send(reminder, {}, await customer()), 'limit for today');
    });

    it('asks Meta once an hour whether it is higher now', async () => {
      await limitTo(1, ago(2 * HOUR));
      await send();
      meta.calls = [];
      meta.tier = 'TIER_2K';
      expect((await send(reminder, {}, await customer())).status).toBe('SENT');
      expect(await row()).toMatchObject({ dailyLimit: 2000 });
      await limitTo(1);
      await refuses(send(reminder, {}, await customer()), 'limit for today');
      meta.tier = null; // no answer changes nothing
      await limitTo(1, ago(2 * HOUR));
      await refuses(send(reminder, {}, await customer()), 'limit for today');
      expect(await row()).toMatchObject({ dailyLimit: 1 });
    });

    it('is no limit when Meta says so, or says nothing', async () => {
      for (const perDay of [-1, null]) {
        await db.approvedAccount.updateMany({ data: { dailyLimit: perDay } });
        expect((await send(reminder, {}, await customer())).status).toBe('SENT');
        expect((await list.list(owner)).accounts[0]!.limit).toBeNull();
      }
    });

    it.each([['TIER_250', 250], ['TIER_10K', 10_000], ['TIER_UNLIMITED', -1], ['SOMETHING_NEW', null]])('reads %s', async (tier, perDay) => {
      meta.tier = tier;
      await event('business_capability_update', { max_daily_conversations_per_business: 'TIER_250' });
      await sync.sweep();
      expect(await row()).toMatchObject({ dailyLimit: perDay, businessId: '900' });
    });
  });

  describe("Meta's warnings about the wrong kind", () => {
    const warn = (violation_type: string, restriction_type?: string, secondsAgo = 0, expiration?: number) =>
      event('account_update', {
        event: 'ACCOUNT_RESTRICTION', violation_info: { violation_type }, ...(restriction_type && { restriction_info: [{ restriction_type, expiration }] }),
      }, desk.wabaId!, Math.floor(Date.now() / 1000) - secondsAgo);
    const shown = async (user = owner) => (await list.list(user)).accounts[0]!.warning;

    it('tells owners and admins, not agents, and only this account', async () => {
      const agent = await person(owner.organizationId, Role.AGENT);
      await db.numberAssignment.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, userId: agent.userId } });
      await addNumber();
      await warn('UTILITY_TEMPLATE_ABUSE');
      expect((await list.list(owner)).accounts.map((a) => a.warning?.kind)).toEqual(['WARNED', undefined]);
      expect(await shown(agent)).toBeNull();
      expect(realtime.emitApprovedUpdated).toHaveBeenCalled();
    });

    it('follows a suspension until it is lifted or over', async () => {
      const end = Math.floor(Date.now() / 1000) + 7 * 86400;
      await warn('UTILITY_TEMPLATE_ABUSE', 'RESTRICTED_UTILITY_TEMPLATES', 50, end);
      expect(await shown()).toMatchObject({ kind: 'SUSPENDED', until: new Date(end * 1000) });
      expect((await row()).nextReadAt.getTime()).toBeLessThanOrEqual(Date.now());
      await warn('UTILITY_TEMPLATE_ABUSE', undefined, 40); // weaker
      await warn('UTILITY_TEMPLATE_ABUSE_RATE_LIMIT_RECOVERY', undefined, 30); // about something else
      await warn('UTILITY_TEMPLATE_ABUSE_UNBAN', undefined, 60); // from before
      expect(await shown()).toMatchObject({ kind: 'SUSPENDED' });
      await warn('UTILITY_TEMPLATE_ABUSE_UNBAN', undefined, 20);
      expect(await shown()).toBeNull();
      await warn('UTILITY_TEMPLATE_ABUSE', 'RESTRICTED_UTILITY_TEMPLATES', 50, end); // once more, late
      expect(await shown()).toBeNull();
      await warn('UTILITY_TEMPLATE_ABUSE_RATE_LIMIT', 'RATE_LIMITED_UTILITY_TEMPLATE_MESSAGING', 5, Math.floor(Date.now() / 1000) - 1);
      expect(await shown()).toBeNull();
    });

    it('takes every message for advertising from the moment that Meta does', async () => {
      expect((await offers()).messages.find((m) => m.id === reminder.id)).toBeDefined();
      const seen = ask(reminder);
      await warn('UTILITY_TEMPLATE_ABUSE', 'RESTRICTED_UTILITY_TEMPLATES', 5, Math.floor(Date.now() / 1000) + 7 * 86400);
      const now = () => db.approvedMessage.findUniqueOrThrow({ where: { id: reminder.id } });
      expect(await now()).toMatchObject({ category: 'MARKETING', adAllowedAt: null });
      await refuses(messages.sendApproved(owner, chat.id, seen), /./);

      // Meta's list can be behind. It neither makes it cheaper again nor takes back the owner's yes.
      await db.approvedMessage.update({ where: { id: reminder.id }, data: { adAllowedAt: new Date() } });
      await sync.sweep();
      expect(await now()).toMatchObject({ category: 'MARKETING', comingCategory: null, adAllowedAt: expect.any(Date) });
      await refuses(messages.sendApproved(owner, chat.id, seen), /advertising/i);

      await warn('UTILITY_TEMPLATE_ABUSE_UNBAN');
      await db.approvedAccount.updateMany({ data: { nextReadAt: new Date() } });
      await sync.sweep();
      expect((await now()).category).toBe('UTILITY');
    });

    const suspend = (secondsAgo = 5) => warn('UTILITY_TEMPLATE_ABUSE', 'RESTRICTED_UTILITY_TEMPLATES', secondsAgo, Math.floor(Date.now() / 1000) + 7 * 86400);
    const isApproved = (m: ApprovedMessage, secondsAgo = 0) => event('message_template_status_update', {
      event: 'APPROVED', message_template_id: Number(m.metaId), message_template_name: m.metaName, message_template_category: 'UTILITY', reason: 'NONE',
    }, desk.wabaId!, Math.floor(Date.now() / 1000) - secondsAgo);

    it.each([['before', 60], ['after', 0]])('takes one for advertising that was approved %s that moment', async (_, secondsAgo) => {
      const m = await make({ status: 'WAITING', sentAt: ago(HOUR) });
      await suspend(30);
      await isApproved(m, secondsAgo);
      expect(await db.approvedMessage.findUnique({ where: { id: m.id } })).toMatchObject({ status: 'APPROVED', category: 'MARKETING', adAllowedAt: null, adSince: expect.any(Date) });
      expect(await offers()).toMatchObject({ messages: [], undecided: 2 });
      await refuses(send(m), /./, 'APPROVED_CHANGED');
      // An owner allows it. Neither another event nor the list takes that back.
      await db.approvedMessage.update({ where: { id: m.id }, data: { adAllowedAt: new Date() } });
      await event('template_category_update', { message_template_id: Number(m.metaId), message_template_name: m.metaName, new_category: 'UTILITY' });
      await sync.sweep();
      expect((await offers()).messages).toMatchObject([{ id: m.id, isAdvertising: true }]);
    });

    it('takes it for advertising when both come at the same moment', async () => {
      for (let i = 0; i < 6; i++) {
        const m = await make({ status: 'WAITING', sentAt: ago(HOUR) });
        await db.approvedAccount.updateMany({ data: { warning: null, warnedAt: null, warnedUntil: null } });
        await Promise.all([isApproved(m), suspend(6 - i)]);
        expect(await db.approvedMessage.findUnique({ where: { id: m.id } })).toMatchObject({ status: 'APPROVED', category: 'MARKETING' });
      }
    });

    it('takes it for advertising when it comes while the list is read, and reads the list again soon', async () => {
      const m = await make({ status: 'WAITING', sentAt: ago(HOUR) });
      meta.onRequest = async (call) => { if (call.includes('message_templates')) { meta.onRequest = null; await suspend(); } };
      await db.approvedAccount.updateMany({ data: { nextReadAt: new Date(0) } });
      await sync.sweep();
      expect(await db.approvedMessage.findMany({ where: { id: { in: [m.id, reminder.id] } }, select: { status: true, category: true } }))
        .toEqual([{ status: 'APPROVED', category: 'MARKETING' }, { status: 'APPROVED', category: 'MARKETING' }]);
      expect((await row()).nextReadAt.getTime()).toBeLessThanOrEqual(Date.now());
      await sync.sweep();
      expect((await row()).nextReadAt.getTime()).toBeGreaterThan(Date.now() + HOUR / 2);
    });

    it('ignores other restrictions', async () => {
      await warn('SPAM', 'RESTRICTED_BIZ_INITIATED_MESSAGING');
      expect(await row()).toMatchObject({ warning: null, warnedAt: null });
    });
  });

  it('remembers for each person that they were told what approved messages are', async () => {
    expect((await offers()).isKnown).toBe(false);
    await list.seen(owner);
    expect((await offers()).isKnown).toBe(true);
    expect((await offers(chat, await person(owner.organizationId, Role.ADMIN))).isKnown).toBe(false);
  });

  it('takes only a real yes to advertising', () => {
    const problems = (type: typeof SendApprovedDto | typeof SendApprovedMessageDto, key: string, value: unknown) =>
      validateSync(plainToInstance(type as typeof SendApprovedDto, { [key]: value }, { enableImplicitConversion: true })).map((e) => e.property);
    for (const value of ['false', 'true', 1, 'no', null]) {
      expect(problems(SendApprovedDto, 'isAdvertising', value)).toContain('isAdvertising');
      if (value !== null) expect(problems(SendApprovedMessageDto, 'asAdvertising', value)).toContain('asAdvertising');
    }
    for (const value of [true, false]) {
      expect(problems(SendApprovedDto, 'isAdvertising', value)).not.toContain('isAdvertising');
      expect(problems(SendApprovedMessageDto, 'asAdvertising', value)).not.toContain('asAdvertising');
    }
  });

  it('gives the files of a joined chat to the clean-up when the chat goes, also by the version before', async () => {
    await db.chatEvent.create({ data: { organizationId: owner.organizationId, conversationId: chat.id, kind: 'JOINED', sourceId: 'chat-before', at: new Date() } });
    await db.$executeRaw`DELETE FROM "Conversation" WHERE "id" = ${chat.id}`;
    expect(await db.fileCleanup.count({ where: { conversationId: 'chat-before' } })).toBe(1);
  });
});
