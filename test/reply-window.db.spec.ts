import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger, type HttpException } from '@nestjs/common';
import { PrismaClient, Role, type Prisma, type WhatsAppNumber } from '@prisma/client';
import { AssignmentsService } from 'src/assignments/assignments.service';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import { FreeRepliesService } from 'src/free-replies/free-replies.service';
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
const TOO_LATE = 'WhatsApp lets you reply only within 24 hours after the customer writes. You can answer when they write again.';
const ago = (ms: number) => new Date(Date.now() - ms);
const unix = (at: Date) => String(Math.floor(at.getTime() / 1000));

/** WhatsApp's 24 hours on official numbers that are in no phone app. For the others see phone-app.db.spec.ts. */
databaseSuite('answering within 24 hours', () => {
  const meta = new FakeMeta();
  const env: Partial<Env> = { NODE_ENV: 'test', META_APP_ID: '1', META_APP_SECRET: 'made-up' };
  const other = { sendText: jest.fn() }; // 360dialog and QR
  let db: PrismaClient;
  let chats: ConversationsService;
  let messages: MessagesService;
  let live: WebhookProcessor;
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
  const on = (number: WhatsAppNumber, value: object) =>
    live.process({
      data: {
        kind: 'meta', source: number.provider === 'META' ? 'META' : 'THREESIXTYDIALOG', receivedAt: new Date().toISOString(),
        payload: { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: { phone_number_id: number.phoneNumberId }, ...value } }] }] },
      },
      attemptsMade: 0, opts: {},
    } as never);
  const inbound = async (sent = new Date(), number = desk, more: object = { type: 'text', text: { body: 'Hello' } }): Promise<string> => {
    const id = `w${++serial}`;
    await on(number, { messages: [{ from: ANN, id, timestamp: unix(sent), ...more }] });
    return id;
  };
  const chat = async (number = desk) => {
    const { id } = await db.conversation.findFirstOrThrow({ where: { whatsappNumberId: number.id } });
    return chats.toDto(await chats.loadAccessible(owner, id));
  };
  const send = async (number = desk) => messages.send(owner, (await chat(number)).id, { text: 'Hi', clientId: `x${++serial}` } as never);
  const sent = () => meta.calls.filter((c) => c.endsWith('/messages')).length;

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
    const blocks = new NumberBlocksService(db as never, numbers, whatsapp, credentials, new FreeRepliesService(db as never, realtime as never));
    messages = new MessagesService(db as never, chats, whatsapp, realtime as never, none, credentials, numbers, blocks, none, none);
    live = new WebhookProcessor(
      db as never, chats, new AssignmentsService(db as never, chats, realtime as never), realtime as never, config, none,
      none, credentials, { add: jest.fn() } as never, { isUnwanted: () => false } as never, numbers, blocks,
      { customerWrote: () => Promise.resolve() } as never, { customerWrote: () => Promise.resolve() } as never,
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

  it.each(['META', 'THREESIXTYDIALOG'] as const)('is possible for 24 hours after the customer wrote (%s)', async (provider) => {
    const number = provider === 'META' ? desk : await add({ provider });
    const wrote = ago(23 * HOUR);
    wrote.setMilliseconds(0);
    await inbound(wrote, number);
    expect(await chat(number)).toMatchObject({ canReply: true, replyBlock: null, canReplyUntil: new Date(wrote.getTime() + DAY) });
    expect((await send(number)).status).toBe('SENT');

    await db.conversation.updateMany({ data: { customerWroteAt: ago(DAY + 1000) } });
    expect(await chat(number)).toMatchObject({ canReply: false, replyBlock: 'TOO_LATE', canReplyUntil: null });
    const before = [sent(), other.sendText.mock.calls.length];
    await expect(send(number)).rejects.toThrow(TOO_LATE);
    expect([sent(), other.sendText.mock.calls.length]).toEqual(before);

    await inbound(new Date(), number);
    expect((await chat(number)).canReply).toBe(true);
  });

  it('counts from the newest message, also when an older one comes late', async () => {
    await inbound(ago(HOUR));
    await inbound(ago(30 * HOUR));
    const { canReplyUntil } = await chat();
    expect(canReplyUntil!.getTime()).toBeGreaterThan(Date.now() + 22 * HOUR);
  });

  it('does not start when Meta reports that the customer changed their number', async () => {
    const notice = { type: 'system', system: { type: 'user_changed_number', body: 'Ann changed their number' } };
    await inbound(ago(2 * DAY));
    await inbound(new Date(), desk, notice);
    expect(await chat()).toMatchObject({ canReply: false, replyBlock: 'TOO_LATE' });
    await inbound(new Date(), desk, { type: 'sticker', sticker: {} }); // written, though we cannot show it
    expect((await chat()).canReply).toBe(true);
  });

  it('is not possible when all that ever came is older', async () => {
    await inbound(ago(25 * HOUR));
    expect((await chat()).replyBlock).toBe('TOO_LATE');
  });

  it('does not start with our own message, or in an empty chat', async () => {
    const contact = await db.contact.create({ data: { organizationId: owner.organizationId, waId: ANN } });
    await db.conversation.create({ data: { organizationId: owner.organizationId, whatsappNumberId: desk.id, contactId: contact.id } });
    expect(await chat()).toMatchObject({ canReply: false, replyBlock: 'NOT_YET' });
  });

  it('does not end when an official number is connected again', async () => {
    await inbound(ago(HOUR));
    await db.whatsAppNumber.update({ where: { id: desk.id }, data: { linkChangedAt: new Date() } });
    expect((await chat()).canReply).toBe(true);
  });

  it('never ends on a QR number', async () => {
    const qr = await add({ provider: 'UNOFFICIAL', wabaId: null });
    await inbound(ago(HOUR)); // the contact
    const contact = await db.contact.findFirstOrThrow();
    await db.conversation.create({
      data: { organizationId: owner.organizationId, whatsappNumberId: qr.id, contactId: contact.id, customerWroteAt: ago(9 * DAY), replyRefusedAt: ago(DAY) },
    });
    expect(await chat(qr)).toMatchObject({ canReply: true, canReplyUntil: null, replyBlock: null });
    expect((await send(qr)).status).toBe('SENT');
  });

  it.each(['at once', 'later'])('ends when WhatsApp refuses %s, without a phone in the reason, until they write again', async (when) => {
    await inbound();
    if (when === 'at once') meta.broken = { path: '/messages', status: 400, code: 131047 };
    const { id } = await send();
    if (when === 'later') {
      const { waMessageId } = await db.message.findUniqueOrThrow({ where: { id } });
      await on(desk, { statuses: [{ id: waMessageId, status: 'failed', timestamp: unix(new Date()), errors: [{ code: 131047 }] }] });
    }
    meta.broken = null;
    expect(await db.message.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'FAILED', canRetry: false, errorMessage: TOO_LATE });
    expect(await chat()).toMatchObject({ canReply: false, replyBlock: 'REFUSED' });
    expect(realtime.emitConversationUpdated).toHaveBeenLastCalledWith(owner.organizationId, desk.id, expect.objectContaining({ canReply: false }));
    await expect(send()).rejects.toThrow(TOO_LATE);
    await inbound(new Date(Date.now() + 1000));
    expect((await chat()).canReply).toBe(true);
  });

  it('lets nobody try an earlier failure again when the time is over', async () => {
    await inbound();
    meta.broken = { path: '/messages', status: 400, code: 131026 };
    const { id, canRetry } = await send();
    meta.broken = null;
    expect(canRetry).toBe(true);
    await db.conversation.updateMany({ data: { customerWroteAt: ago(DAY + 1000) } });
    const refused = await messages.retry(owner, (await chat()).id, id).catch((err: HttpException) => err.getResponse());
    expect(refused).toEqual({ statusCode: 400, error: 'Bad Request', code: 'REPLY_TIME_OVER', message: TOO_LATE }); // the app acts on the code
    expect(await db.message.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'FAILED', canRetry: true });
  });

  it('does not depend on an import from the time when the number was in a phone app', async () => {
    await inbound(ago(HOUR));
    const { organizationId, id: whatsappNumberId } = desk;
    await db.phoneImport.create({ data: { organizationId, whatsappNumberId, startedAt: ago(MINUTE) } });
    expect(await chat()).toMatchObject({ canReply: true, replyBlock: null });
  });

  describe('the migration', () => {
    const file = '../prisma/migrations/20261227150000_reply_window_on_official_numbers/migration.sql';
    const statements = readFileSync(join(__dirname, file), 'utf8').replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    const migrate = async () => {
      for (const sql of statements) await db.$executeRawUnsafe(sql);
    };
    const wroteAt = async (number = desk) => (await db.conversation.findFirstOrThrow({ where: { whatsappNumberId: number.id } })).customerWroteAt;
    const forget = () => db.conversation.updateMany({ data: { customerWroteAt: null } });

    it('takes the newest message of the customer, so that no open chat closes', async () => {
      const newest = ago(2 * HOUR);
      newest.setMilliseconds(0);
      await inbound(ago(3 * DAY));
      await inbound(newest);
      await send(); // ours is newer, and does not count
      const second = await workspace();
      await forget();
      expect((await chat()).canReply).toBe(false); // what would happen without it
      await migrate();
      expect(await wroteAt()).toEqual(newest);
      expect((await chat()).canReply).toBe(true);
      await migrate(); // a second time changes nothing
      expect(await wroteAt()).toEqual(newest);
      expect(await db.conversation.count({ where: { organizationId: second.organizationId } })).toBe(0);
    });

    it.each(['META', 'THREESIXTYDIALOG'] as const)('fills chats of %s, also those that know only an older message', async (provider) => {
      const number = await add({ provider });
      const newest = ago(2 * HOUR);
      newest.setMilliseconds(0);
      await inbound(newest, number);
      for (const customerWroteAt of [null, ago(3 * DAY)]) {
        await db.conversation.updateMany({ data: { customerWroteAt } });
        await migrate();
        expect(await wroteAt(number)).toEqual(newest);
      }
    });

    it('also counts a message the customer deleted, and a tap on a button', async () => {
      const deleted = await inbound(ago(3 * HOUR));
      await on(desk, { messages: [{ from: ANN, id: `w${++serial}`, timestamp: unix(new Date()), type: 'revoke', revoke: { original_message_id: deleted } }] });
      await forget();
      await migrate();
      expect((await wroteAt())!.getTime()).toBeLessThan(Date.now() - 2 * HOUR);
      await inbound(ago(HOUR), desk, { type: 'button', button: { text: 'Yes' } });
      await forget();
      await migrate();
      expect((await wroteAt())!.getTime()).toBeGreaterThan(Date.now() - 2 * HOUR);
    });

    it('does not count Meta’s own notices', async () => {
      await inbound(ago(2 * DAY));
      await inbound(new Date(), desk, { type: 'system', system: { type: 'user_changed_number' } });
      await forget();
      await migrate();
      expect((await wroteAt())!.getTime()).toBeLessThan(Date.now() - DAY);
    });

    it('never moves the time back, and leaves copied messages, phone-app and QR numbers alone', async () => {
      const known = ago(MINUTE);
      await inbound(ago(HOUR));
      await db.conversation.updateMany({ data: { customerWroteAt: known } });
      const others = [await add({ onPhoneApp: true }), await add({ provider: 'UNOFFICIAL', wabaId: null }), await add()];
      const contact = await db.contact.findFirstOrThrow();
      for (const [i, { id: whatsappNumberId }] of others.entries()) {
        const { id: conversationId } = await db.conversation.create({ data: { organizationId: owner.organizationId, whatsappNumberId, contactId: contact.id } });
        await db.message.create({
          data: {
            organizationId: owner.organizationId, conversationId, direction: 'INBOUND', status: 'DELIVERED', createdAt: ago(HOUR),
            importedAt: i === 2 ? new Date() : null, // copied from a phone
          },
        });
      }
      await migrate();
      expect(await wroteAt()).toEqual(known);
      for (const number of others) expect(await wroteAt(number)).toBeNull();
    });

    it('changes data only, so the version before runs on it', () => {
      expect(statements.map((s) => s.split(/\s+/)[0])).toEqual(['SET', 'UPDATE', 'RESET']);
    });
  });
});
