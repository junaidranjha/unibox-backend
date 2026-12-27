import { Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
import { AWAY, WELCOME } from 'src/number-hours/automatic';
import { MessagesController } from 'src/messages/messages.controller';
import { MessagesService } from 'src/messages/messages.service';
import { ReactionsService } from 'src/messages/reactions.service';
import { WebhookProcessor } from 'src/webhooks/webhooks.processor';
import { NumberBlocksService } from 'src/whatsapp-numbers/number-blocks.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { MetaCloudProvider } from 'src/whatsapp/providers/meta-cloud.provider';
import { PAYMENT_MISSING } from 'src/whatsapp/send-error';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { FakeMeta } from './fixtures/fake-meta';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ANN = '15550003001';
const ago = (ms: number) => new Date(Date.now() - ms);
const unix = (at: Date) => String(Math.floor(at.getTime() / 1000));

databaseSuite('answering one message, and reacting', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up', REPLY_TOOLS_ENABLED: true };
  let db: PrismaClient;
  let chats: ConversationsService;
  let api: MessagesController;
  let messages: MessagesService;
  let free: FreeRepliesService;
  let live: WebhookProcessor;
  let whatsapp: WhatsAppService;
  const realtime = {
    emitConversationUpdated: jest.fn(), emitConversationCreated: jest.fn(), emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(), emitNumberUpdated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]),
  };
  let serial = Date.now();
  let owner: AuthenticatedUser;
  let priya: AuthenticatedUser;
  let desk: WhatsAppNumber;
  let posted: { body: Record<string, any>; id: string }[] = [];

  const member = async (organizationId: string, name: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `q${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x' } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id };
  };
  const workspace = async (): Promise<AuthenticatedUser> => {
    const org = await db.organization.create({ data: { name: 'O', slug: `q${++serial}` } });
    return member(org.id, 'Olivia Stone', Role.OWNER);
  };
  const add = async (more: Partial<Prisma.WhatsAppNumberUncheckedCreateInput> = {}): Promise<WhatsAppNumber> => {
    const id = `7${++serial}`;
    meta.onboard('waba', { id, display_phone_number: `+${id}` });
    meta.tokens.set(`t-${id}`, 'waba');
    return db.whatsAppNumber.create({
      data: {
        organizationId: owner.organizationId, provider: 'META', phoneNumberId: id, wabaId: 'waba', displayPhone: `+${id}`,
        displayName: 'Desk', accessToken: `t-${id}`, metaLink: 'RECEIVING', ...more,
      },
    });
  };
  const on = (value: object, number = desk) =>
    live.process({
      data: {
        kind: 'meta', source: 'META', receivedAt: new Date().toISOString(),
        payload: { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: { phone_number_id: number.phoneNumberId }, ...value } }] }] },
      },
      attemptsMade: 0, opts: {},
    } as never);
  const write = async (body: string, at = new Date(), more: object = {}): Promise<string> => {
    const id = `w${++serial}`;
    await on({ messages: [{ from: ANN, id, timestamp: unix(at), type: 'text', text: { body }, ...more }] });
    return (await db.message.findFirstOrThrow({ where: { waMessageId: id } })).id;
  };
  const chatId = async () => (await db.conversation.findFirstOrThrow({ where: { whatsappNumberId: desk.id } })).id;
  const chat = async () => chats.toDto(await chats.loadAccessible(owner, await chatId()));
  const all = async () => chats.listMessages(owner, await chatId(), { limit: 50 } as never);
  const one = async (id: string) => (await all()).find((m) => m.id === id)!;
  const send = async (text: string, replyTo?: string, user = owner) =>
    api.send(user, await chatId(), { text, clientId: `c${++serial}`, replyTo } as never);
  const react = async (id: string, emoji: string | null, user = owner, undo?: boolean) => api.react(user, await chatId(), id, { emoji, undo });
  const status = (id: string, state: string, code?: number) =>
    on({ statuses: [{ id, status: state, timestamp: unix(new Date()), recipient_id: ANN, ...(code && { errors: [{ code }] }) }] });
  const waId = async (id: string) => (await db.message.findUniqueOrThrow({ where: { id } })).waMessageId;

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    env.META_GRAPH_API_URL = await meta.start();
    meta.onSend = (_, body, id) => void posted.push({ body, id });
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
    const none = {} as never;
    const credentials = new CredentialsService({ get: () => '' } as never);
    whatsapp = new WhatsAppService(config, new MetaCloudProvider(config), none, none);
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never);
    const numbers = new WhatsAppNumbersService(db as never, realtime as never, credentials, none, whatsapp);
    free = new FreeRepliesService(db as never, realtime as never);
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, free);
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, none, none);
    const reactions = new ReactionsService(db as never, chats, messages, whatsapp, realtime as never);
    api = new MessagesController(messages, none, reactions, chats, config);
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
    jest.clearAllMocks();
    env.REPLY_TOOLS_ENABLED = true;
    Object.assign(meta, { calls: [], broken: null, onRequest: null });
    await db.organization.deleteMany();
    owner = await workspace();
    priya = await member(owner.organizationId, 'Priya Nair', Role.ADMIN);
    desk = await add();
    posted = [];
  });

  describe('a quote', () => {
    it('goes to WhatsApp with the reply, and is shown with who wrote what', async () => {
      const asked = await write('Do you bake without nuts?', ago(5 * MINUTE));
      const answer = await send('Yes', asked);
      expect(posted[0]!.body).toMatchObject({ context: { message_id: await waId(asked) }, text: { body: 'Yes' } });
      expect(answer.quote).toEqual({ message: expect.objectContaining({ id: asked, direction: 'INBOUND', text: 'Do you bake without nuts?' }) });
      // Our own messages can be quoted too.
      const again = await send('As I said', answer.id);
      expect(again.quote!.message).toMatchObject({ id: answer.id, senderName: 'Olivia Stone', sentByUserId: owner.userId });
    });

    it('is not added to other messages', async () => {
      await write('Hello');
      expect((await send('Hi')).quote).toBeNull();
      expect(posted[0]!.body).not.toHaveProperty('context');
    });

    it('is sent again when the message is tried again', async () => {
      const asked = await write('Hello');
      meta.broken = { path: '/messages', status: 429 };
      const failed = await send('Hi', asked);
      expect(failed).toMatchObject({ status: 'FAILED', canRetry: true });
      meta.broken = null;
      await api.retry(owner, await chatId(), failed.id);
      expect(posted[0]!.body.context).toEqual({ message_id: await waId(asked) });
    });

    it('is no reason to refuse a message that went out already, when only the answer got lost', async () => {
      const asked = await write('Hello');
      const body = { text: 'Hi', clientId: 'the-same-one', replyTo: asked } as never;
      const sent = await api.send(owner, await chatId(), body);
      await on({ messages: [{ from: ANN, id: `w${++serial}`, timestamp: unix(new Date()), type: 'revoke', revoke: { original_message_id: await waId(asked) } }] });
      expect(await api.send(owner, await chatId(), body)).toMatchObject({ id: sent.id, status: 'SENT' });
      expect(posted).toHaveLength(1);
    });

    it('of a customer is read from what is stored, also from older messages', async () => {
      const ours = await write('Hello', ago(3 * MINUTE)).then(() => send('We open at nine'));
      const id = await write('Also on Sunday?', new Date(), { context: { from: desk.displayPhone, id: await waId(ours.id) } });
      expect((await one(id)).quote!.message).toMatchObject({ id: ours.id, text: 'We open at nine' });
    });

    it('says so when the original is gone or never came', async () => {
      const asked = await write('Secret', ago(MINUTE));
      const answer = await send('Fine', asked);
      await on({ messages: [{ from: ANN, id: `w${++serial}`, timestamp: unix(new Date()), type: 'revoke', revoke: { original_message_id: await waId(asked) } }] });
      expect((await one(answer.id)).quote).toEqual({ message: null });
      const id = await write('I meant this one', new Date(), { context: { from: ANN, id: 'wamid.unknown' } });
      expect((await one(id)).quote).toEqual({ message: null });
      await expect(send('Again', asked)).rejects.toThrow('You cannot reply to that message any more');
    });

    it('leads straight back to an old original, also over many messages of the same second', async () => {
      const newest = await write('Newest');
      const conversationId = await chatId();
      const second = ago(20 * MINUTE);
      await db.message.createMany({
        data: Array.from({ length: 1100 }, (_, i) => ({
          organizationId: owner.organizationId, conversationId, direction: 'INBOUND' as const, type: 'TEXT' as const,
          status: 'DELIVERED' as const, text: `${i}`, createdAt: i < 1050 ? second : ago(10 * MINUTE),
        })),
      });
      const rows = await db.message.findMany({ where: { conversationId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const from = rows[7]!.id;
      const back = (before: string, user = owner) => chats.listMessages(user, conversationId, { limit: 50, from, before } as never);
      const first = await back(newest);
      expect(first).toHaveLength(1000);
      const rest = await back(first[0]!.id);
      expect([...rest, ...first].map((m) => m.id)).toEqual(rows.slice(7, -1).map((m) => m.id));

      const agent = await member(owner.organizationId, 'Ann Agent', Role.AGENT);
      await expect(back(newest, agent)).rejects.toThrow();
      await expect(back(newest, await workspace())).rejects.toThrow(NotFoundException);
      // Only a message of this chat is a place to go to.
      desk = await add();
      await write('Elsewhere');
      const elsewhere = chats.listMessages(owner, await chatId(), { limit: 50, from } as never);
      await expect(elsewhere).rejects.toThrow('This message is no longer available.');
    });

    it('never comes from another chat or workspace', async () => {
      const asked = await write('Private to us');
      const foreign = await db.conversation.findFirstOrThrow({ include: { contact: true } });
      const mine = desk;
      owner = await workspace();
      desk = await add();
      await write('Hello');
      await expect(send('Hi', asked)).rejects.toThrow('You cannot reply to that message any more');
      const id = await write('Quote', new Date(), { context: { from: ANN, id: await waId(asked) } });
      expect((await one(id)).quote).toEqual({ message: null });
      await expect(api.send(owner, foreign.id, { text: 'Hi', replyTo: asked } as never)).rejects.toThrow(NotFoundException);
      await expect(api.react(owner, foreign.id, asked, { emoji: '👍' })).rejects.toThrow(NotFoundException);
      await expect(api.react(owner, await chatId(), asked, { emoji: '👍' })).rejects.toThrow(NotFoundException);
      await expect(api.keepWaiting(owner, foreign.id, asked)).rejects.toThrow(NotFoundException);
      expect(posted).toHaveLength(0);
      expect(mine.organizationId).not.toBe(owner.organizationId);
    });

    it('is not offered on QR numbers, while it is switched off, or to an agent who cannot see the chat', async () => {
      const asked = await write('Hello');
      const agent = await member(owner.organizationId, 'Ali', Role.AGENT);
      await expect(send('Hi', asked, agent)).rejects.toThrow();
      await expect(react(asked, '👍', agent)).rejects.toThrow();
      env.REPLY_TOOLS_ENABLED = false;
      await expect(async () => send('Hi', asked)).rejects.toThrow(NotFoundException);
      await expect(async () => react(asked, '👍')).rejects.toThrow(NotFoundException);
      expect((await send('Hi')).status).toBe('SENT');
      env.REPLY_TOOLS_ENABLED = true;
      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { provider: 'UNOFFICIAL' } });
      await expect(send('Hi', asked)).rejects.toThrow('Desk cannot reply to one message yet');
      await expect(react(asked, '👍')).rejects.toThrow('Reactions do not work on Desk yet');
      expect(posted).toHaveLength(1);
    });
  });

  describe('messages that still wait', () => {
    // One clock for the whole block: the same minute is the same time, also when a second passes.
    const now = Math.floor(Date.now() / 1000) * 1000;
    const at = (minutes: number) => new Date(now - minutes * MINUTE);

    it('are counted, and stay in "Needs reply" only when somebody wants that', async () => {
      const first = await write('Nuts?', at(9));
      const second = await write('Delivery?', at(8));
      await write('Price?', at(7));
      const answer = await send('No nuts', first);
      expect(answer.stillWaiting).toBe(2);
      expect((await chat()).waitingSince).toBeNull();

      expect((await api.keepWaiting(owner, await chatId(), answer.id)).waitingSince).toEqual(at(8));
      // It is not lost when something is counted again.
      await status((await waId(answer.id))!, 'delivered');
      await chats.refreshWaiting(await chatId());
      expect((await chat()).waitingSince).toEqual(at(8));

      // Answering the next one leaves only the last.
      const next = await send('Yes, we deliver', second);
      expect(next.stillWaiting).toBe(1);
      expect((await api.keepWaiting(owner, await chatId(), next.id)).waitingSince).toEqual(at(7));
      expect(await send('Ten')).not.toHaveProperty('stillWaiting');
      expect((await chat()).waitingSince).toBeNull();
    });

    it('are none when the newest was answered, or an earlier answer was for all', async () => {
      const first = await write('One', at(9));
      const second = await write('Two', at(8));
      expect(await send('Two', second)).not.toHaveProperty('stillWaiting');
      const late = await send('One', first);
      expect(late).not.toHaveProperty('stillWaiting');
      expect((await api.keepWaiting(owner, await chatId(), late.id)).waitingSince).toBeNull();
    });

    it('leave out what a teammate answered at the same time', async () => {
      const first = await write('Nuts?', at(9));
      const second = await write('Delivery?', at(8));
      await write('Price?', at(7));
      const answer = await send('No nuts', first);
      const other = await send('Yes, we deliver', second, priya);
      expect((await api.keepWaiting(owner, await chatId(), answer.id)).waitingSince).toEqual(at(7));
      // Nobody has to say it twice, and it holds when either answer is counted again.
      expect((await api.keepWaiting(owner, await chatId(), other.id)).waitingSince).toEqual(at(7));
      await status((await waId(other.id))!, 'failed', 131026);
      expect((await chat()).waitingSince).toEqual(at(7));
    });

    it('stay although a second answer is still on its way', async () => {
      const first = await write('Nuts?', at(9));
      const second = await write('Delivery?', at(8));
      await write('Price?', at(7));
      const answer = await send('No nuts', first);
      const send2 = meta.onSend;
      let kept: Promise<unknown> | undefined;
      meta.onSend = (...args) => {
        kept = chatId().then((id) => api.keepWaiting(owner, id, answer.id));
        send2?.(...args);
      };
      const slow = whatsapp.sendText.bind(whatsapp);
      const late = jest.spyOn(whatsapp, 'sendText').mockImplementation(async (req) => {
        const sent = await slow(req);
        await kept;
        return sent;
      });
      const next = await send('Yes, we deliver', second, priya).finally(() => {
        late.mockRestore();
        meta.onSend = send2;
      });
      expect(next).not.toHaveProperty('stillWaiting');
      expect((await chat()).waitingSince).toEqual(at(7));
    });

    it('do not come back once somebody answered everything', async () => {
      const first = await write('Nuts?', at(9));
      await write('Price?', at(7));
      const answer = await send('No nuts', first);
      await send('And everything costs ten');
      const extra = await write('Thanks. And parking?');
      await send('In the yard', extra);
      expect((await api.keepWaiting(owner, await chatId(), answer.id)).waitingSince).toBeNull();
    });

    it('do not come back when an answered one is tried again', async () => {
      const first = await write('One', at(9));
      await write('Two', at(8));
      const answer = await send('Hi', first);
      await api.keepWaiting(owner, await chatId(), answer.id);
      await status((await waId(answer.id))!, 'failed', 131026);
      await send('Both');
      expect(await api.retry(owner, await chatId(), answer.id)).not.toHaveProperty('stillWaiting');
      expect((await chat()).waitingSince).toBeNull();
    });

    it('are asked about again when the answer is tried again and nobody answered them', async () => {
      const first = await write('One', at(9));
      await write('Two', at(8));
      const answer = await send('Hi', first);
      await status((await waId(answer.id))!, 'failed', 131026);
      expect((await api.retry(owner, await chatId(), answer.id)).stillWaiting).toBe(1);
    });

    it('still wait after older messages were copied from the phone', async () => {
      const first = await write('One', at(9));
      await write('Two', at(8));
      await api.keepWaiting(owner, await chatId(), (await send('Hi', first)).id);
      await chats.settle([await chatId()], new Date());
      await chats.refreshWaiting(await chatId());
      expect((await chat()).waitingSince).toEqual(at(8));
    });

    it('can have the same second', async () => {
      const second = at(5);
      const ids = [await write('One', second), await write('Two', second), await write('Three', second)].sort();
      expect((await send('First', ids[0])).stillWaiting).toBe(2);
    });

    it('all wait again when the answer did not arrive', async () => {
      const first = await write('One', at(9));
      await write('Two', at(8));
      const answer = await send('Hi', first);
      await api.keepWaiting(owner, await chatId(), answer.id);
      await status((await waId(answer.id))!, 'failed', 131026);
      expect((await chat()).waitingSince).toEqual(at(9));
    });
  });

  describe('a reaction', () => {
    it('is given, changed and taken back, and says who gave it', async () => {
      const id = await write('Thank you!');
      expect(await react(id, '👍')).toMatchObject({ ownReaction: '👍', ownReactionBy: { userId: owner.userId, name: 'Olivia Stone' } });
      expect(posted[0]!.body).toEqual({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: `+${ANN}`, type: 'reaction',
        reaction: { message_id: await waId(id), emoji: '👍' },
      });
      await react(id, '👍'); // twice: nothing new
      expect(posted).toHaveLength(1);
      expect(await react(id, '❤️', priya)).toMatchObject({ ownReaction: '❤️', ownReactionBy: { name: 'Priya Nair' } });
      expect(await react(id, null)).toMatchObject({ ownReaction: null, ownReactionBy: null });
      expect(posted.map((p) => p.body.reaction.emoji)).toEqual(['👍', '❤️', '']);
      expect(realtime.emitMessageUpdated).toHaveBeenLastCalledWith(owner.organizationId, desk.id, expect.objectContaining({ message: expect.objectContaining({ id, ownReaction: null }) }));
      await react(id, null);
      expect(posted).toHaveLength(3);
    });

    it('of several people at once ends as the one that WhatsApp got last', async () => {
      const id = await write('Hello');
      const people = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => member(owner.organizationId, `P${n}`, Role.ADMIN)));
      for (let round = 0; round < 8; round++) {
        await Promise.all(people.map((p, i) => react(id, ['👍', '❤️', '😂', '😮', '😢', '🙏'][i]!, p)));
        expect((await one(id)).ownReaction).toBe(posted.at(-1)!.body.reaction.emoji);
      }
    }, 60_000); // many rounds, which take long while the computer is busy

    it('that an undo gave back and WhatsApp refuses later is told to who pressed, not to who gave it first', async () => {
      const id = await write('Hello');
      await react(id, '👍', priya);
      await react(id, '❤️');
      await react(id, '👍', owner, true);
      await status(posted[2]!.id, 'failed', 131009);
      expect(await one(id)).toMatchObject({ ownReaction: '❤️', ownReactionBy: { name: 'Olivia Stone' } });
      expect(realtime.emitMessageUpdated).toHaveBeenLastCalledWith(owner.organizationId, desk.id, expect.objectContaining({ refusedReactionOf: owner.userId }));
    });

    it('is no answer: the chat keeps waiting and stays unread', async () => {
      const id = await write('Thank you!');
      const before = await chat();
      await react(id, '👍');
      expect(await chat()).toEqual(before);
      expect(before.waitingSince).not.toBeNull();
    });

    it('that replaced one of a teammate or of the phone can be undone', async () => {
      const id = await write('Hello');
      await react(id, '👍', priya);
      await react(id, '❤️');
      await expect(react(id, '😂', owner, true)).rejects.toThrow('changed since');
      await expect(react(id, '👍', priya, true)).rejects.toThrow('changed since'); // not theirs to undo
      expect(await react(id, '👍', owner, true)).toMatchObject({ ownReaction: '👍', ownReactionBy: { name: 'Priya Nair' } });
      await react(id, null);
      expect(await react(id, '👍', owner, true)).toMatchObject({ ownReaction: '👍', ownReactionBy: { name: 'Priya Nair' } });

      await db.whatsAppNumber.update({ where: { id: desk.id }, data: { onPhoneApp: true } });
      await db.message.update({ where: { id }, data: { customerReaction: null } });
      await on({ message_echoes: [{ from: desk.displayPhone, to: ANN, id: `w${++serial}`, timestamp: unix(new Date(Date.now() + 2000)), type: 'reaction', reaction: { message_id: await waId(id), emoji: '🙏' } }] });
      expect(await one(id)).toMatchObject({ ownReaction: '🙏', ownReactionBy: null });
      await db.message.update({ where: { id }, data: { ownReactionAt: ago(1000) } });
      expect(await react(id, '❤️')).toMatchObject({ ownReactionBy: { userId: owner.userId } });
      expect(await react(id, '🙏', owner, true)).toMatchObject({ ownReaction: '🙏', ownReactionBy: null });
    });

    it('goes back to the one before when WhatsApp refuses it afterwards', async () => {
      const id = await write('Hello');
      await react(id, '👍', priya);
      await react(id, '❤️');
      await status(posted[1]!.id, 'failed', 131009);
      expect(await one(id)).toMatchObject({ ownReaction: '👍', ownReactionBy: { name: 'Priya Nair' } });
      expect(realtime.emitMessageUpdated).toHaveBeenLastCalledWith(owner.organizationId, desk.id, expect.objectContaining({ refusedReactionOf: owner.userId }));
      realtime.emitMessageUpdated.mockClear();
      await status(posted[1]!.id, 'failed', 131009); // a repeat
      expect(realtime.emitMessageUpdated).not.toHaveBeenCalled();
      await status(posted[0]!.id, 'failed', 131009);
      expect(await one(id)).toMatchObject({ ownReaction: null, ownReactionBy: null });
    });

    it('does not come back through a later one that is refused too', async () => {
      const id = await write('Hello');
      await react(id, '👍');
      await react(id, '❤️');
      await status(posted[0]!.id, 'failed', 131009);
      expect((await one(id)).ownReaction).toBe('❤️');
      await status(posted[1]!.id, 'failed', 131009);
      expect((await one(id)).ownReaction).toBeNull();
    });

    it('that is refused before we know its id is found when the event is handled again', async () => {
      const id = await write('Hello');
      let early: Promise<unknown> | undefined;
      const send = meta.onSend!;
      meta.onRequest = async (call) => {
        if (!call.endsWith('/messages')) return;
        early = status('wamid.not-known-yet', 'failed', 131009).then(() => 'done', () => 'again');
        await early;
      };
      await react(id, '👍');
      meta.onRequest = null;
      expect(await early).toBe('again');
      await status(posted[0]!.id, 'failed', 131009);
      expect((await one(id)).ownReaction).toBeNull();
      // Later, a refusal of something that is not ours is no reason to try again.
      await expect(status('wamid.of-another-tool', 'failed', 131026)).resolves.not.toThrow();
      meta.onSend = send;
    });

    it('that is not taken changes nothing and says why', async () => {
      const id = await write('Hello');
      await react(id, '👍', priya);
      meta.broken = { path: '/messages', status: 429 };
      await expect(react(id, '❤️')).rejects.toMatchObject({ status: 422, message: expect.stringContaining('Too many messages') });
      meta.broken = { path: '/messages', status: 500 };
      await expect(react(id, '❤️')).rejects.toMatchObject({ status: 422, message: 'WhatsApp did not answer.' });
      expect(await one(id)).toMatchObject({ ownReaction: '👍', ownReactionBy: { name: 'Priya Nair' } });
      meta.broken = { path: '/messages', status: 400, code: 131047 };
      await expect(react(id, '❤️')).rejects.toMatchObject({ response: { code: 'REPLY_TIME_OVER' } });
      expect((await chat()).canReply).toBe(false);
      meta.broken = null;
      await expect(react(id, '❤️')).rejects.toMatchObject({ response: { code: 'REPLY_TIME_OVER' } });
    });

    it('that is refused for good says so in a way that offers no second try', async () => {
      const id = await write('Hello');
      const refuse = (code: number) => (meta.broken = { path: '/messages', status: 400, code } as never);
      refuse(131009);
      await expect(react(id, '❤️')).rejects.toMatchObject({ status: 400, message: 'WhatsApp did not accept it.' });
      refuse(368);
      await expect(react(id, '❤️')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('restricted') });
      expect((await one(id)).ownReaction).toBeNull();
    });

    it('is only for messages of customers that WhatsApp still allows', async () => {
      const old = await write('Old', ago(30 * DAY + MINUTE));
      const id = await write('Hello');
      const ours = await send('Hi');
      await expect(react(old, '👍')).rejects.toThrow('last 30 days');
      await expect(react(ours.id, '👍')).rejects.toThrow('cannot react');
      for (const emoji of ['ok', '👍👍', '', '❤']) await expect(react(id, emoji)).rejects.toThrow('one emoji');
      await on({ messages: [{ from: ANN, id: `w${++serial}`, timestamp: unix(new Date()), type: 'revoke', revoke: { original_message_id: await waId(id) } }] });
      await expect(react(id, '👍')).rejects.toThrow('cannot react');
      expect(posted).toHaveLength(1);
    });

    it('stays when the teammate who gave it leaves, without a name', async () => {
      const id = await write('Hello');
      await react(id, '👍', priya);
      await db.user.delete({ where: { id: priya.userId } });
      expect(await one(id)).toMatchObject({ ownReaction: '👍', ownReactionBy: { userId: null, name: null } });
    });
  });

  describe('next to automatic messages and free replies', () => {
    /** It is stored at once and goes out in the background. */
    const says = async (clientId: string) => {
      await messages.sendAutomatic(desk, await chatId(), { text: 'By itself', clientId });
      for (let i = 0; i < 100; i++) {
        const sent = await db.message.findFirst({ where: { clientId, status: 'SENT' } });
        if (sent) return sent;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('The automatic message did not go out');
    };

    it('says that the quoted message was the welcome message, not a person or the phone', async () => {
      await write('Hello', ago(2 * MINUTE));
      const greeting = await says(WELCOME);
      const id = await write('Thanks for this', new Date(), { context: { from: desk.displayPhone, id: greeting.waMessageId } });
      expect((await one(id)).quote!.message).toMatchObject({ id: greeting.id, automatic: 'WELCOME', senderName: null });
      expect((await send('You are welcome', greeting.id)).quote!.message).toMatchObject({ automatic: 'WELCOME' });
    });

    it('keeps newer messages waiting although a number answered them by itself', async () => {
      const first = await write('One', ago(3 * MINUTE));
      const second = await write('Two', ago(2 * MINUTE));
      await says(WELCOME);
      const answer = await send('To the first', first);
      expect(answer.stillWaiting).toBe(1);
      await api.keepWaiting(owner, await chatId(), answer.id);
      expect((await chat()).waitingSince).toEqual((await one(second)).createdAt);
      await says(`${AWAY}1`);
      await chats.refreshWaiting(await chatId());
      expect((await chat()).waitingSince).toEqual((await one(second)).createdAt);
    });

    it('hears from a refused reaction that a payment method is missing, as from a reply', async () => {
      const id = await write('Hello');
      const refusedAt = async () => (await db.replyCount.findUnique({ where: { whatsappNumberId: desk.id } }))?.refusedAt ?? null;
      await status('wamid.of-another-tool', 'failed', PAYMENT_MISSING);
      expect(await refusedAt()).toBeNull();
      await react(id, '👍');
      await status(posted.at(-1)!.id, 'failed', PAYMENT_MISSING);
      expect(await refusedAt()).not.toBeNull();
      expect((await one(id)).ownReaction).toBeNull();
    });
  });
});
