import { Logger } from '@nestjs/common';
import { MessageType, PrismaClient, Role } from '@prisma/client';
import type { LiveAlertDto } from 'src/alerts/dto/live-alert.dto';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import { AssignmentsService } from 'src/assignments/assignments.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { ListConversationsQueryDto } from 'src/conversations/dto/conversation.dto';
import { AlertMailer } from 'src/mail/alert-mailer';
import { MailService } from 'src/mail/mail.service';
import { ReminderEmailsService } from 'src/reminders/reminder-emails.service';
import { RemindersService } from 'src/reminders/reminders.service';
import { FakeSmtp } from './fixtures/fake-smtp';
import { databaseSuite, testDatabaseUrl } from './test-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const inFuture = (ms: number) => new Date(Date.now() + ms);
const ALWAYS = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, all: true, until: '08:00', from: '20:00', to: '08:00' }));

databaseSuite('reminders', () => {
  const smtp = new FakeSmtp();
  const env: Partial<Env> = {
    NODE_ENV: 'test', ALERT_EMAILS_ENABLED: true, SMTP_HOST: '127.0.0.1', MAIL_FROM: 'app@here.test', FRONTEND_URL: 'https://app.test',
  };
  const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
  const told: { to: string; alert: LiveAlertDto }[] = [];
  const realtime = {
    emitAlert: jest.fn((_: string, to: string, alert: LiveAlertDto) => told.push({ to, alert })),
    emitConversationUpdated: jest.fn(),
    emitConversationCreated: jest.fn(),
    emitConversationAssigned: jest.fn(),
  };
  let db: PrismaClient;
  let chats: ConversationsService;
  let assignments: AssignmentsService;
  let reminders: RemindersService;
  let otherServer: RemindersService;
  let mailer: AlertMailer;

  let orgId: string;
  let owner: AuthenticatedUser;
  let sara: AuthenticatedUser; // an agent who works on `desk`
  let omar: AuthenticatedUser; // an agent who does not
  let desk: string;
  let id: string; // Sara's chat, answered, read
  let serial = Date.now();

  /** Somebody who has been away for a while. */
  const person = async (organizationId: string, name: string, role: Role): Promise<AuthenticatedUser> => {
    const email = `r${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x', emailConfirmedAt: ago(DAY) } });
    const { id: membershipId } = await db.membership.create({
      data: { organizationId, userId: user.id, role, timeZone: 'UTC', lastActiveAt: ago(2 * HOUR) },
    });
    return { userId: user.id, email, organizationId, role, membershipId };
  };
  const workspace = async () => (await db.organization.create({ data: { name: 'O', slug: `r${++serial}` } })).id;
  const chat = async (by: AuthenticatedUser | null, lastMessageAt = ago(HOUR), more: { waitingSince?: Date; unreadCount?: number } = {}) =>
    (await db.conversation.create({
      data: {
        organizationId: orgId, whatsappNumberId: desk, lastMessageAt, lastMessagePreview: 'See you then', ...more,
        contactId: (await db.contact.create({ data: { organizationId: orgId, waId: `49${++serial}`, profileName: 'Hannah Weiss' } })).id,
        ...(by && { assignment: { create: { organizationId: orgId, userId: by.userId } } }),
      },
    })).id;
  const receive = (conversationId = id, text = 'One more thing') =>
    chats.recordInboundMessage({ conversationId, organizationId: orgId, waMessageId: `in-${++serial}`, type: MessageType.TEXT, text, timestamp: new Date() });
  const set = (user = sara, conversationId = id, at = inFuture(HOUR), userId?: string) => reminders.set(user, conversationId, { at, userId });
  /** As if it had been set yesterday for a moment ago. */
  const timeComes = (conversationId = id, before = MINUTE) =>
    db.reminder.update({ where: { conversationId }, data: { at: ago(before), setAt: ago(DAY) } });
  const listed = async (user: AuthenticatedUser, query: Partial<ListConversationsQueryDto> = {}) => {
    const { data, meta } = await chats.list(user, { page: 1, limit: 30, ...query } as ListConversationsQueryDto);
    expect(meta.total).toBeGreaterThanOrEqual(data.length);
    return data.map((c) => c.id);
  };
  const has = async (user: AuthenticatedUser, scope: ListConversationsQueryDto['scope'], conversationId = id) =>
    (await listed(user, { scope })).includes(conversationId);
  const events = async (conversationId = id) => (await chats.events(owner, conversationId)).map((e) => e.kind);
  const stored = (conversationId = id) => db.reminder.findUnique({ where: { conversationId } });
  const alert = (who: AuthenticatedUser, data: object) =>
    db.numberAlert.upsert({
      where: { membershipId_whatsappNumberId: { membershipId: who.membershipId, whatsappNumberId: desk } },
      create: { membershipId: who.membershipId, whatsappNumberId: desk, ...data },
      update: data,
    });

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    await smtp.start();
    env.SMTP_PORT = smtp.port;
    db = new PrismaClient({ datasourceUrl: testDatabaseUrl });
    chats = new ConversationsService(db as never, { toClientUrl: (_: string, url: string | null) => url } as never, realtime as never);
    assignments = new AssignmentsService(db as never, chats, realtime as never);
    const live = new LiveAlertsService(db as never, realtime as never);
    reminders = new RemindersService(db as never, chats, live);
    otherServer = new RemindersService(db as never, chats, live);
    mailer = new AlertMailer(db as never, new MailService(config), config);
    new ReminderEmailsService(db as never, mailer, config);
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    told.length = 0;
    Object.assign(smtp, { mails: [], mode: 'ok', onMail: undefined });
    await db.organization.deleteMany();
    await db.user.deleteMany();
    orgId = await workspace();
    owner = await person(orgId, 'Olivia', Role.OWNER);
    sara = await person(orgId, 'Sara', Role.AGENT);
    omar = await person(orgId, 'Omar', Role.AGENT);
    ({ id: desk } = await db.whatsAppNumber.create({
      data: {
        organizationId: orgId, displayName: 'Desk', displayPhone: '+442079460011', phoneNumberId: `7${++serial}`, accessToken: 't',
        assignments: { create: { organizationId: orgId, userId: sara.userId } },
      },
    }));
    id = await chat(sara);
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await smtp.stop();
    jest.restoreAllMocks();
  });

  describe('setting one', () => {
    it('puts the chat away for the whole team, and "Reminders" shows it to whoever may see it', async () => {
      const at = inFuture(HOUR);
      const dto = await set(sara, id, at);
      expect(dto.reminder).toMatchObject({ userId: sara.userId, userName: 'Sara', at, returnedAt: null });
      expect(realtime.emitConversationUpdated).toHaveBeenLastCalledWith(orgId, desk, expect.objectContaining({ id, reminder: expect.objectContaining({ at }) }));
      for (const user of [owner, sara]) {
        expect(await has(user, 'all')).toBe(false);
        expect(await has(user, 'reminders')).toBe(true);
        expect((await chats.counts(user)).remindersByNumber).toEqual({ [desk]: 1 });
      }
      expect(await has(sara, 'mine')).toBe(false);
      expect(await listed(omar, { scope: 'reminders' })).toEqual([]);
      expect((await chats.counts(omar)).remindersByNumber).toEqual({});
    });

    it('stays in every list, in its place, while the customer waits', async () => {
      const waiting = await chat(sara, ago(2 * HOUR), { waitingSince: ago(2 * HOUR), unreadCount: 1 });
      await set(sara, waiting);
      expect(await listed(owner)).toEqual([id, waiting]);
      expect(await has(owner, 'needs-reply', waiting)).toBe(true);
      expect(await has(owner, 'reminders', waiting)).toBe(true);
      expect(await chats.counts(owner)).toMatchObject({ unread: 1, needsReply: 1 });
      await db.conversation.update({ where: { id: waiting }, data: { waitingSince: null } }); // answered
      expect(await listed(owner)).toEqual([id]);
      expect(await chats.counts(owner)).toMatchObject({ unread: 0 });
    });

    it('stays in the lists of whoever was mentioned and has not seen it', async () => {
      await set();
      await db.conversationNote.create({
        data: { organizationId: orgId, conversationId: id, authorId: sara.userId, text: 'Look', mentions: { create: { userId: owner.userId } } },
      });
      expect(await has(owner, 'all')).toBe(true);
      expect(await has(sara, 'all')).toBe(false);
      await chats.markRead(owner, id);
      expect(await has(owner, 'all')).toBe(false);
    });

    it('stays in the lists, or comes back to them, when the last message was not sent', async () => {
      await db.message.create({
        data: { organizationId: orgId, conversationId: id, direction: 'OUTBOUND', type: MessageType.TEXT, text: 'See you', status: 'SENT', waMessageId: 'out-1' },
      });
      await db.conversation.update({ where: { id }, data: { lastMessageId: (await db.message.findFirstOrThrow({ where: { conversationId: id } })).id } });
      await set();
      expect(await has(sara, 'all')).toBe(false);
      await chats.updateMessageStatus(desk, 'out-1', 'FAILED', { reason: 'No', canRetry: true });
      expect(await has(sara, 'all')).toBe(true);
      expect(await has(sara, 'reminders')).toBe(true);
    });

    it('is found by searching', async () => {
      await set();
      const other = await chat(sara);
      await db.contact.updateMany({ where: { conversations: { some: { id: other } } }, data: { profileName: 'Tom Berg' } });
      await set(sara, other);
      expect(await listed(owner, { q: 'Hannah' })).toEqual([id]);
      expect(await listed(owner, { q: 'Hannah', scope: 'reminders' })).toEqual([id]);
      expect(await listed(owner, { q: 'Hannah', scope: 'unassigned' })).toEqual([]);
    });

    it('sorts "Reminders" by time, and pages without gaps', async () => {
      const others = [await chat(sara), await chat(owner)];
      await set(sara, id, inFuture(2 * HOUR));
      await set(sara, others[0], inFuture(3 * HOUR));
      await set(owner, others[1], inFuture(HOUR));
      expect(await listed(owner, { scope: 'reminders' })).toEqual([others[1], id, others[0]]);
      expect(await listed(owner, { scope: 'reminders', page: 2, limit: 2 })).toEqual([others[0]]);
    });

    it('makes a chat that nobody has yours, and nothing else', async () => {
      const free = await chat(null);
      expect((await set(sara, free)).assignment).toMatchObject({ userId: sara.userId });
      await expect(set(owner, free)).rejects.toMatchObject({ status: 409 });
      expect((await stored(free))!.userId).toBe(sara.userId);
    });

    it('moves the time, and then it is a new one', async () => {
      await set();
      await timeComes();
      await reminders.sweep();
      await set(sara, id, inFuture(DAY));
      expect(await stored()).toMatchObject({ returnedAt: null, toldAt: null });
      expect(await has(sara, 'all')).toBe(false);
    });

    it('refuses times that are over or too far, resolved chats and people who do not see the chat', async () => {
      await expect(set(sara, id, ago(1))).rejects.toMatchObject({ status: 400 });
      await expect(set(sara, id, inFuture(400 * DAY))).rejects.toMatchObject({ status: 400 });
      await expect(set(omar)).rejects.toMatchObject({ status: 403 });
      const stranger = await person(await workspace(), 'Eve', Role.OWNER);
      await expect(set(stranger)).rejects.toMatchObject({ status: 404 });
      await chats.updateStatus(sara, id, 'RESOLVED');
      await expect(set()).rejects.toMatchObject({ status: 409 });
      expect(await db.reminder.count()).toBe(0);
    });
  });

  it('waits for somebody who is resolving the chat, and is refused then', async () => {
    let refused: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await tx.conversation.update({ where: { id }, data: { status: 'RESOLVED' } });
      refused = expect(set()).rejects.toMatchObject({ status: 409 });
      await new Promise((done) => setTimeout(done, 200));
    });
    await refused;
    expect(await stored()).toBeNull();
  });

  describe('removing it', () => {
    it('may be done by whoever sees the chat, and a manager can put it back for its owner', async () => {
      const at = inFuture(HOUR);
      await set(sara, id, at);
      await expect(reminders.remove(omar, id)).rejects.toMatchObject({ status: 403 });
      const stranger = await person(await workspace(), 'Eve', Role.OWNER);
      await expect(reminders.remove(stranger, id)).rejects.toMatchObject({ status: 404 });
      await expect(chats.events(omar, id)).rejects.toMatchObject({ status: 403 });
      await expect(chats.events(stranger, id)).rejects.toMatchObject({ status: 404 });
      expect((await reminders.remove(owner, id)).reminder).toBeNull();
      expect(await has(sara, 'mine')).toBe(true);
      expect(await events()).toEqual(['REMINDER_REMOVED']);
      expect((await set(owner, id, at, sara.userId)).reminder).toMatchObject({ userId: sara.userId, at });
      expect(await events()).toEqual([]);
    });

    it('is said in the chat when somebody else did it, once, to those who may see the chat', async () => {
      await set();
      jest.clearAllMocks();
      await Promise.all([reminders.remove(owner, id), reminders.remove(owner, id)]);
      expect(await chats.events(sara, id)).toMatchObject([
        { kind: 'REMINDER_REMOVED', reminder: { userId: sara.userId, userName: 'Sara', byUserId: owner.userId, byUserName: 'Olivia' } },
      ]);
      await expect(chats.events(omar, id)).rejects.toMatchObject({ status: 403 });
      // One's own needs no line, nor one that had come back already.
      await set();
      await reminders.remove(sara, id);
      await set();
      await timeComes();
      await reminders.sweep();
      await reminders.remove(owner, id);
      expect(await events()).toEqual(['REMINDER_DUE', 'REMINDER_REMOVED']);
    });

    it('takes back only the line of an undo, and the line outlives both people', async () => {
      await set();
      await reminders.remove(owner, id);
      await db.conversationEvent.updateMany({ data: { createdAt: ago(HOUR) } });
      await set();
      expect(await events()).toEqual(['REMINDER_REMOVED']); // she sets a new one herself
      await reminders.remove(owner, id);
      await set(owner, id, inFuture(HOUR), sara.userId);
      expect(await events()).toEqual(['REMINDER_REMOVED']); // the one of an hour ago stays
      const admin = await person(orgId, 'Ada', Role.ADMIN);
      await db.user.deleteMany({ where: { id: { in: [owner.userId, sara.userId] } } });
      expect(await chats.events(admin, id)).toMatchObject([{ kind: 'REMINDER_REMOVED', reminder: { userId: null, userName: null, byUserId: null, byUserName: null } }]);
    });

    it('happens when the chat is resolved, given away or given back', async () => {
      await set();
      await chats.updateStatus(sara, id, 'RESOLVED');
      expect(await stored()).toBeNull();
      await chats.updateStatus(sara, id, 'OPEN');

      await set();
      await assignments.assign(owner, id, omar.userId);
      expect(await stored()).toBeNull();
      expect(await has(omar, 'mine')).toBe(true);

      await assignments.assign(owner, id, sara.userId);
      await set();
      await db.membership.update({ where: { id: sara.membershipId }, data: { canHandOver: true } });
      await assignments.assign(sara, id, omar.userId);
      expect(await stored()).toBeNull();

      await set(omar);
      await assignments.unassign(owner, id);
      expect(await stored()).toBeNull();
      expect(await events()).toEqual([]);
    });

    it('does not happen when a manager gives the chat to whoever has it already', async () => {
      await set();
      await assignments.assign(owner, id, sara.userId);
      expect(await stored()).not.toBeNull();
    });

    it('happens in the next round when its owner has left, or an older server gave the chat away', async () => {
      await set();
      await db.conversationAssignment.update({ where: { conversationId: id }, data: { userId: owner.userId } });
      expect((await chats.get(owner, id)).reminder).toBeNull();
      await reminders.sweep();
      expect(await stored()).toBeNull();

      const other = await chat(sara);
      await set(sara, other);
      await db.membership.delete({ where: { id: sara.membershipId } });
      await reminders.sweep();
      expect(await stored(other)).toBeNull();
      expect(await has(owner, 'all', other)).toBe(true);
    });
  });

  describe('the customer writes before', () => {
    it('brings the chat back at once and says why, above the message', async () => {
      await set();
      const { message } = await receive();
      expect(await stored()).toBeNull();
      expect(await listed(owner)).toEqual([id]);
      const [event] = await chats.events(sara, id);
      expect(event).toMatchObject({ kind: 'REMINDER_EARLY', reminder: { userId: sara.userId, userName: 'Sara' } });
      expect(event.at.getTime()).toBeLessThan(message.createdAt.getTime());
      await reminders.sweep();
      expect(told).toEqual([]); // nothing is left that could come back a second time
      expect(await events()).toEqual(['REMINDER_EARLY']);
    });

    it('says it once, also for two messages at one time, and not when the chat was back already', async () => {
      await set();
      await Promise.all([receive(), receive(), receive()]);
      expect(await events()).toEqual(['REMINDER_EARLY']);

      const other = await chat(sara);
      await set(sara, other);
      await timeComes(other);
      await reminders.sweep();
      await receive(other);
      expect(await events(other)).toEqual(['REMINDER_DUE']);
      expect(await stored(other)).toBeNull();
    });

    it('or exactly when its time comes: one reason, not two', async () => {
      const one = await chat(sara);
      await set(sara, one);
      await timeComes(one);
      let received: Promise<unknown> = Promise.resolve();
      await db.$transaction(async (tx) => {
        await tx.reminder.update({ where: { conversationId: one }, data: { returnedAt: new Date() } });
        await tx.conversationEvent.create({ data: { organizationId: orgId, conversationId: one, kind: 'REMINDER_DUE' } });
        received = receive(one);
        await new Promise((done) => setTimeout(done, 300));
      });
      await received;
      expect(await events(one)).toEqual(['REMINDER_DUE']);
    });

    it('never leaves a waiting customer put aside, whichever comes first', async () => {
      for (let i = 0; i < 8; i++) {
        const one = await chat(sara);
        await Promise.all([set(sara, one), receive(one)]);
        expect(await has(owner, 'all', one)).toBe(true);
      }
    });
  });

  describe('its time comes', () => {
    it('stands on top of the lists of whoever asked, until they open it', async () => {
      const newer = await chat(sara, ago(MINUTE));
      await set();
      await timeComes();
      await reminders.sweep();
      expect((await chats.get(sara, id)).reminder!.returnedAt).not.toBeNull();
      expect(await listed(sara)).toEqual([id, newer]);
      expect(await listed(sara, { scope: 'mine' })).toEqual([id, newer]);
      expect(await listed(owner)).toEqual([newer, id]);
      expect(await listed(owner, { scope: 'reminders' })).toEqual([]);
      const [event] = await chats.events(owner, id);
      expect(event).toMatchObject({ kind: 'REMINDER_DUE', reminder: { userId: sara.userId } });
      expect(Date.now() - event.at.getTime()).toBeGreaterThan(MINUTE - 1);

      await chats.markRead(owner, id);
      expect(await stored()).not.toBeNull();
      await chats.markRead(sara, id);
      expect(await stored()).toBeNull();
      expect(await listed(sara)).toEqual([newer, id]);
    });

    it('pages through chats on top and the others, each once', async () => {
      const all = [id];
      for (let i = 1; i < 7; i++) all.push(await chat(sara, ago(i * MINUTE)));
      for (const one of all.slice(0, 3)) {
        await set(sara, one);
        await timeComes(one);
      }
      await reminders.sweep();
      const pages = [];
      for (let page = 1; page <= 4; page++) pages.push(await listed(sara, { page, limit: 2 }));
      expect(pages.map((p) => p.length)).toEqual([2, 2, 2, 1]);
      expect(new Set(pages.flat())).toEqual(new Set(all));
      expect(new Set(pages.flat().slice(0, 3))).toEqual(new Set(all.slice(0, 3)));
      expect((await chats.list(sara, { page: 2, limit: 2 } as ListConversationsQueryDto)).meta.total).toBe(7);
    });

    it('is not away any longer, even when no server has looked yet', async () => {
      await set();
      await timeComes();
      expect(await has(owner, 'all')).toBe(true);
      expect(await has(owner, 'reminders')).toBe(false);
    });

    it('tells only them, once, also with two servers', async () => {
      await set();
      await timeComes();
      await Promise.all([reminders.sweep(), otherServer.sweep()]);
      await reminders.sweep();
      expect(told).toEqual([{ to: sara.userId, alert: expect.objectContaining({ kind: 'REMINDER', sound: true, popup: true, conversationId: id, text: null }) }]);
      expect(await events()).toEqual(['REMINDER_DUE']);
    });

    it('waits for the end of quiet hours to tell them, but the chat is back', async () => {
      await alert(sara, { quiet: 'DAYS', quietDays: ALWAYS });
      await set();
      await timeComes();
      await reminders.sweep();
      expect(told).toEqual([]);
      expect(await listed(sara)).toEqual([id]);
      await alert(sara, { quiet: 'NEVER' });
      await reminders.sweep();
      expect(told).toHaveLength(1);
    });

    it('says nothing after quiet hours when they opened the chat meanwhile', async () => {
      await alert(sara, { quiet: 'DAYS', quietDays: ALWAYS });
      await set();
      await timeComes();
      await reminders.sweep();
      await chats.markRead(sara, id);
      await alert(sara, { quiet: 'NEVER' });
      await reminders.sweep();
      expect(told).toEqual([]);
    });

    it('waits for whoever holds the whole chat, and does not stop them', async () => {
      await set();
      await timeComes();
      let swept: Promise<unknown> = Promise.resolve();
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${id} FOR UPDATE`;
        swept = reminders.sweep();
        await new Promise((done) => setTimeout(done, 300));
        await tx.reminder.deleteMany({ where: { conversationId: id } });
      });
      await swept;
      expect(await stored()).toBeNull();
      expect(await events()).toEqual([]);
      expect(Logger.prototype.error).not.toHaveBeenCalled(); // no deadlock
    });

    it('goes on with the others when one fails', async () => {
      const other = await chat(sara);
      for (const one of [id, other]) {
        await set(sara, one);
        await timeComes(one);
      }
      realtime.emitConversationUpdated.mockImplementationOnce(() => {
        throw new Error('gone');
      });
      await reminders.sweep();
      expect(told).toHaveLength(2);
    });
  });

  describe('by email', () => {
    const back = async (toldBefore = 6 * MINUTE) => {
      await set();
      await timeComes(id, 10 * MINUTE);
      await reminders.sweep();
      await db.reminder.updateMany({ data: { toldAt: ago(toldBefore) } });
    };

    it('goes to them once when they are away, without name or words of the customer', async () => {
      await back();
      await mailer.sweep(0);
      await mailer.sweep(0);
      expect(smtp.mails.map((m) => m.to)).toEqual([sara.email]);
      const { text } = smtp.mails[0];
      expect(text).toContain(`https://app.test/inbox?chat=${id}`);
      expect(text).toContain('Desk');
      expect(text).not.toMatch(/Hannah|See you|\b49\d{6}/);
    });

    it('goes again for the next one that they set, and only one row is kept', async () => {
      await back();
      await mailer.sweep(0);
      await chats.markRead(sara, id);
      await set();
      await db.reminder.updateMany({ data: { at: ago(9 * MINUTE), setAt: ago(HOUR) } });
      await reminders.sweep();
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(2);
      expect(await db.alertEmail.count()).toBe(1);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['they did something in the app since', () => db.membership.update({ where: { id: sara.membershipId }, data: { lastActiveAt: ago(5.5 * MINUTE) } })],
      ['they were here just before', async () => {
        await db.reminder.updateMany({ data: { toldAt: ago(MINUTE) } });
        await db.membership.update({ where: { id: sara.membershipId }, data: { lastActiveAt: ago(2 * MINUTE) } });
      }],
      ['they opened the chat', () => chats.markRead(sara, id)],
      ['they want no emails about this number', () => alert(sara, { email: false })],
      ['they have quiet hours', () => alert(sara, { quiet: 'DAYS', quietDays: ALWAYS })],
      ['their address is not confirmed', () => db.user.update({ where: { id: sara.userId }, data: { emailConfirmedAt: null } })],
      ['it is old', async () => {
        await db.reminder.updateMany({ data: { toldAt: ago(25 * HOUR) } });
        await db.membership.update({ where: { id: sara.membershipId }, data: { lastActiveAt: ago(2 * DAY) } });
      }],
      ['we have not told them yet', () => db.reminder.updateMany({ data: { toldAt: null } })],
    ])('does not go when %s', async (_, change) => {
      await back();
      await change();
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
    });

    it.each<[string, (other: string) => Promise<unknown>]>([
      ['open the chat', (other) => chats.markRead(sara, other)],
      ['get a new reminder of it', (other) => db.reminder.update({ where: { conversationId: other }, data: { setAt: new Date() } })],
    ])('is given up when they %s right before it goes', async (_, change) => {
      await back();
      const other = await chat(sara);
      await set(sara, other);
      await db.reminder.update({ where: { conversationId: other }, data: { at: ago(5 * MINUTE) } });
      await reminders.sweep();
      await db.reminder.updateMany({ data: { toldAt: ago(6 * MINUTE) } });
      smtp.onMail = async () => {
        smtp.onMail = undefined;
        await change(other);
      };
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(1);
    });
  });
});
