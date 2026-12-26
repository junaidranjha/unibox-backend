import { Logger } from '@nestjs/common';
import { LinkedCause, PrismaClient, Role } from '@prisma/client';
import * as argon2 from 'argon2';
import { EmailAddressService } from 'src/auth/email-address.service';
import { PasswordResetService } from 'src/auth/password-reset.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { AlertMailer } from 'src/mail/alert-mailer';
import { MailService } from 'src/mail/mail.service';
import { closeAccount } from 'src/users/close-account';
import { UsersService } from 'src/users/users.service';
import { NumberEmailsService } from 'src/whatsapp-numbers/number-emails.service';
import { lockNumber, recordArrival } from 'src/whatsapp-numbers/number-outages';
import { NumberOutagesService } from 'src/whatsapp-numbers/number-outages.service';
import { NumberTestsService } from 'src/whatsapp-numbers/number-tests.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { FakeSmtp } from './fixtures/fake-smtp';
import { databaseSuite, testDatabaseUrl } from './test-database';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

databaseSuite('emails to owners and admins', () => {
  const smtp = new FakeSmtp();
  const env: Partial<Env> = {
    NODE_ENV: 'test', ALERT_EMAILS_ENABLED: true, SMTP_HOST: '127.0.0.1', MAIL_FROM: 'app@here.test', FRONTEND_URL: 'https://app.test',
  };
  const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
  const realtime = { emitNumberUpdated: jest.fn(), emitNumberAsked: jest.fn() };
  const limits = { hit: jest.fn(), refund: jest.fn(), clear: jest.fn(), remember: jest.fn() };
  let db: PrismaClient;
  let mail: MailService;
  let numbers: WhatsAppNumbersService;
  let outages: NumberOutagesService;
  let tests: NumberTestsService;
  let emails: NumberEmailsService;
  let mailer: AlertMailer;
  let otherServer: AlertMailer;
  let addresses: EmailAddressService;
  let users: UsersService;

  let orgId: string;
  let owner: AuthenticatedUser;
  let admin: AuthenticatedUser;
  let agent: AuthenticatedUser;
  let serial = Date.now();

  const organization = async () => (await db.organization.create({ data: { name: 'O', slug: `m${++serial}` } })).id;
  const person = async (organizationId: string, role: Role, emailConfirmedAt: Date | null = ago(30 * DAY), timeZone = 'Europe/London') => {
    const email = `m${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `Person ${role}`, passwordHash: 'x', emailConfirmedAt } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role, timeZone } });
    return { userId: user.id, email, organizationId, role, membershipId: membership.id } as AuthenticatedUser;
  };
  /** One more server, with emails of its own to send. */
  const server = (withMail = mail): AlertMailer => {
    const one = new AlertMailer(db as never, withMail, config);
    new NumberEmailsService(db as never, one, config, realtime as never);
    return one;
  };
  const add = (more: { onPhoneApp?: boolean } = {}) =>
    db.whatsAppNumber.create({
      data: {
        organizationId: orgId, phoneNumberId: `9${++serial}`, wabaId: '7', displayPhone: '+442079460011', displayName: 'Bookings',
        accessToken: 't', isConnected: true, onPhoneApp: true, lastInboundAt: ago(DAY),
        assignments: { create: { organizationId: orgId, userId: agent.userId } }, ...more,
      },
    });
  const row = (id: string) => db.whatsAppNumber.findUniqueOrThrow({ where: { id } });
  const lose = async (id: string, at: Date, reason: 'PHONE_APP' | 'HERE' = 'PHONE_APP') => numbers.setLink(await row(id), false, at, reason);
  const isBack = async (id: string) => numbers.setLink(await row(id), true, new Date());
  const sentTo = () => smtp.mails.map((m) => m.to).sort();
  const aboutIt = async (viewer: AuthenticatedUser, id: string) =>
    (await outages.addTo(viewer, await numbers.list(viewer))).find((n) => n.id === id)!.outage?.email;
  /** Somebody's test got lost, and they said so `since` ago. */
  const fail = async (id: string, since = MINUTE) => {
    await tests.start(owner, id);
    const test = await db.numberTest.findFirstOrThrow({ where: { whatsappNumberId: id }, orderBy: { sentAt: 'desc' } });
    await db.numberTest.update({ where: { id: test.id }, data: { sentAt: ago(11 * MINUTE + since) } });
    await tests.answer(owner, id, test.id, 'TWO_TICKS');
    await db.numberTest.update({ where: { id: test.id }, data: { answeredAt: ago(since) } });
    return test.id;
  };
  const arrives = (id: string) => db.$transaction(async (tx) => recordArrival(tx, (await lockNumber(tx, id))!, new Date()));

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    await smtp.start();
    env.SMTP_PORT = smtp.port;
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    const none = {} as never;
    mail = new MailService(config);
    numbers = new WhatsAppNumbersService(db as never, realtime as never, none, none, none);
    mailer = new AlertMailer(db as never, mail, config);
    emails = new NumberEmailsService(db as never, mailer, config, realtime as never);
    otherServer = server();
    outages = new NumberOutagesService(db as never, realtime as never, emails);
    tests = new NumberTestsService(db as never, realtime as never);
    addresses = new EmailAddressService(db as never, limits as never, mail, config);
    users = new UsersService(db as never, none, config, none, addresses);
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await smtp.stop();
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    Object.assign(smtp, { mails: [], mode: 'ok', onMail: undefined });
    env.ALERT_EMAILS_ENABLED = true;
    await db.organization.deleteMany();
    await db.user.deleteMany();
    orgId = await organization();
    owner = await person(orgId, Role.OWNER);
    admin = await person(orgId, Role.ADMIN);
    agent = await person(orgId, Role.AGENT);
  });

  describe('a number that stopped working', () => {
    it('is told once to each owner and admin with a confirmed address, five minutes later', async () => {
      const unconfirmed = await person(orgId, Role.ADMIN, null);
      await person(await organization(), Role.OWNER);
      const n = await add();
      await lose(n.id, ago(4 * MINUTE + 50 * SECOND));
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
      const planned = (await aboutIt(agent, n.id))!;
      expect(planned).toMatchObject({ isSent: false, userIds: [owner.userId, admin.userId] });

      await db.numberOutage.updateMany({ data: { startedAt: ago(5 * MINUTE + SECOND) } });
      await Promise.all([mailer.sweep(0), otherServer.sweep(0)]);
      await mailer.sweep(0);
      expect(sentTo()).toEqual([owner.email, admin.email].sort());
      expect(sentTo()).not.toContain(unconfirmed.email);
      expect(await aboutIt(agent, n.id)).toMatchObject({ isSent: true, userIds: expect.arrayContaining([owner.userId, admin.userId]) });
      expect(realtime.emitNumberUpdated).toHaveBeenCalledWith(orgId, n.id);

      const [{ subject, text, html }] = smtp.mails;
      expect(subject).toMatch(/^Bookings lost its connection /);
      expect(text).toContain('Bookings: +44 207 946 0011');
      expect(text).toContain('Why: Disconnected in WhatsApp Business on the phone.');
      expect(text).toContain('New messages still reach the phone with +44 207 946 0011, but not this inbox.');
      expect(text).toContain(`https://app.test/numbers?fix=${n.id}`);
      expect(html).toContain(`href="https://app.test/numbers?fix=${n.id}"`);
    });

    it('says nothing about customers', async () => {
      const n = await add();
      const contact = await db.contact.create({ data: { organizationId: orgId, waId: '15550001234', name: 'Hannah Secret' } });
      await db.conversation.create({
        data: { organizationId: orgId, whatsappNumberId: n.id, contactId: contact.id, lastMessagePreview: 'my private words', lastMessageAt: new Date() },
      });
      await lose(n.id, ago(6 * MINUTE));
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(2);
      for (const m of smtp.mails) expect(JSON.stringify(m)).not.toMatch(/Hannah|private words|5550001234/);
    });

    it('causes no email when it is back after four minutes, or was disconnected here, or is turned off', async () => {
      const [back, here, off] = [await add(), await add(), await add()];
      await lose(back.id, ago(6 * MINUTE));
      await db.whatsAppNumber.update({ where: { id: back.id }, data: { isConnected: false } });
      await isBack(back.id);
      await lose(here.id, ago(6 * MINUTE), 'HERE');
      await lose(off.id, ago(6 * MINUTE));
      await db.whatsAppNumber.update({ where: { id: off.id }, data: { isActive: false } });
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
    });

    it('is looked at again before each email', async () => {
      const n = await add();
      await lose(n.id, ago(6 * MINUTE));
      smtp.onMail = async () => void (await isBack(n.id));
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(1);
      expect(await db.alertEmail.count()).toBe(1);
    });

    it('is not told to somebody who was removed or became an agent meanwhile', async () => {
      await add().then((n) => lose(n.id, ago(6 * MINUTE)));
      const other = await person(orgId, Role.ADMIN);
      smtp.onMail = async ({ to }) => {
        expect(to).toBe(owner.email);
        await db.membership.delete({ where: { id: admin.membershipId } });
        await db.membership.update({ where: { id: other.membershipId }, data: { role: Role.AGENT } });
      };
      await mailer.sweep(0);
      await mailer.sweep(0);
      expect(sentTo()).toEqual([owner.email]);
    });

    it('causes a new email when it stops again, or for another reason', async () => {
      const n = await add();
      await lose(n.id, ago(HOUR));
      await mailer.sweep(0);
      await isBack(n.id);
      await lose(n.id, ago(10 * MINUTE));
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(4);
      await db.numberOutage.updateMany({ where: { endedAt: null }, data: { cause: 'NUMBER_CHANGED' } });
      await mailer.sweep(0);
      expect(smtp.mails.slice(4).map((m) => m.subject)).toEqual(Array(2).fill('The phone for Bookings now uses another number'));
    });

    it('causes none when it was lost long before, or before that person confirmed their address', async () => {
      const n = await add();
      await lose(n.id, ago(2 * DAY));
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
      await db.numberOutage.updateMany({ data: { startedAt: ago(HOUR) } });
      await db.user.update({ where: { id: admin.userId }, data: { emailConfirmedAt: ago(MINUTE) } });
      await mailer.sweep(0);
      expect(sentTo()).toEqual([owner.email]);
      expect(await aboutIt(agent, n.id)).toMatchObject({ isSent: true, userIds: [owner.userId] });
    });

    it('causes none while the switch is off, and no screen speaks of one', async () => {
      env.ALERT_EMAILS_ENABLED = false;
      const n = await add();
      await lose(n.id, ago(6 * MINUTE));
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
      expect(await aboutIt(agent, n.id)).toBeNull();
    });

    it('gives times on the clock of each reader', async () => {
      await db.membership.update({ where: { id: admin.membershipId }, data: { timeZone: 'Asia/Karachi' } });
      await db.membership.update({ where: { id: owner.membershipId }, data: { timeZone: null } });
      const at = ago(6 * MINUTE);
      await add().then((n) => lose(n.id, at));
      await mailer.sweep(0);
      const time = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(at);
      const since = (to: string) => /Since: (.*)/.exec(smtp.mails.find((m) => m.to === to)!.text)![1];
      expect(since(admin.email)).toContain(`, ${time('Asia/Karachi')}`);
      expect(since(owner.email)).toMatch(`, ${time('UTC')} UTC`);
    });
  });

  describe('a test message that got lost', () => {
    it('is told once, not again for a second test, and again after messages had arrived', async () => {
      const n = await add();
      await fail(n.id, 10 * SECOND);
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]); // it can still be taken back
      expect(await aboutIt(agent, n.id)).toMatchObject({ isSent: false });
      await db.numberTest.updateMany({ data: { sentAt: ago(HOUR), answeredAt: ago(MINUTE) } });
      await mailer.sweep(0);
      expect(sentTo()).toEqual([owner.email, admin.email].sort());
      expect(smtp.mails[0].subject).toBe('Bookings is not receiving');

      await numbers.confirmLink(orgId, n.id); // reconnected, and nothing has arrived yet
      await mailer.sweep(0);
      await fail(n.id);
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(2);

      await arrives(n.id);
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { lastInboundAt: ago(DAY) } });
      await fail(n.id);
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(4);
    });

    it('is still told to whoever comes from the email when the number was turned off meanwhile', async () => {
      const n = await add();
      await fail(n.id);
      await db.whatsAppNumber.update({ where: { id: n.id }, data: { isActive: false } });
      const [listed] = await outages.addTo(owner, await numbers.list(owner));
      expect(listed).toMatchObject({ isActive: false, isConnected: true, outage: { cause: 'TEST', email: null } });
      for (const linkedCause of Object.values(LinkedCause).filter((c) => c !== LinkedCause.TEST)) {
        await db.numberOutage.updateMany({ data: { linkedCause } });
        expect(await outages.addTo(owner, await numbers.list(owner))).toMatchObject([{ outage: null }]);
      }
    });

    it('causes no email when the answer is taken back', async () => {
      const n = await add();
      const id = await fail(n.id, SECOND);
      await tests.undo(owner, n.id, id);
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
    });
  });

  describe('the mail server', () => {
    it('is down: nothing is lost, and each person still gets one', async () => {
      const n = await add();
      await lose(n.id, ago(6 * MINUTE));
      await smtp.stop();
      await mailer.sweep(0);
      expect(await db.alertEmail.count()).toBe(0);
      await db.numberOutage.updateMany({ data: { startedAt: ago(10 * MINUTE) } });
      expect(await aboutIt(agent, n.id)).toBeNull(); // nobody is told that an email will come
      await smtp.start();
      await mailer.sweep(0);
      expect(sentTo()).toEqual([owner.email, admin.email].sort());
    });

    it('says "not now": we try again five minutes later', async () => {
      await add().then((n) => lose(n.id, ago(6 * MINUTE)));
      smtp.mode = 'busy';
      await mailer.sweep(0);
      smtp.mode = 'ok';
      await mailer.sweep(0);
      expect(smtp.mails).toEqual([]);
      await db.alertEmail.updateMany({ data: { retryAt: ago(SECOND) } });
      await Promise.all([mailer.sweep(0), otherServer.sweep(0)]);
      expect(smtp.mails).toHaveLength(2);
    });

    const tryAgain = async () => {
      await db.alertEmail.updateMany({ where: { retryAt: { not: null } }, data: { retryAt: ago(SECOND) } });
      await mailer.sweep(0);
    };

    it('goes away in the middle of a round: the others wait for the next one', async () => {
      for (let i = 0; i < 3; i++) await add().then((n) => lose(n.id, ago(6 * MINUTE)));
      let stopped: Promise<void> | undefined;
      smtp.onMail = () => void setTimeout(() => (stopped ??= smtp.stop()), 5);
      await mailer.sweep(50);
      await stopped;
      expect(smtp.mails).toHaveLength(1);
      smtp.onMail = undefined;
      await smtp.start();
      await tryAgain();
      expect(smtp.mails).toHaveLength(6);
    });

    it.each(['no login', 'not this sender', 'no greeting', 'quota'] as const)('says "%s" in the middle of a round: nothing is lost', async (mode) => {
      for (let i = 0; i < 2; i++) await add().then((n) => lose(n.id, ago(6 * MINUTE)));
      Object.assign(env, { SMTP_USER: 'app', SMTP_PASSWORD: 'x' });
      const strict = server(new MailService(config));
      Object.assign(env, { SMTP_USER: '', SMTP_PASSWORD: '' });
      smtp.onMail = () => void (smtp.mode = mode);
      await strict.sweep(0);
      expect(smtp.mails).toHaveLength(1);
      expect(await db.alertEmail.count()).toBe(2); // the rest was not even claimed
      Object.assign(smtp, { mode: 'ok', onMail: undefined });
      await tryAgain();
      expect(smtp.mails).toHaveLength(4);
    });

    it('refuses some for now, again and again: they do not hold up a new one', async () => {
      for (let i = 0; i < 2; i++) await add().then((n) => lose(n.id, ago(10 * MINUTE)));
      smtp.mode = 'quota';
      for (let i = 0; i < 4; i++) await mailer.sweep(0);
      await db.alertEmail.updateMany({ data: { retryAt: ago(SECOND) } });
      const fresh = await add();
      await lose(fresh.id, ago(6 * MINUTE));
      await mailer.sweep(0);
      expect(await db.alertEmail.count({ where: { event: { startsWith: (await db.numberOutage.findFirstOrThrow({ where: { whatsappNumberId: fresh.id } })).id } } })).toBe(1);
    });

    it('is not given more emails by a server that stops', async () => {
      for (let i = 0; i < 3; i++) await add().then((n) => lose(n.id, ago(6 * MINUTE)));
      const stopping = server();
      smtp.onMail = () => stopping.onModuleDestroy();
      await stopping.sweep(0);
      expect(smtp.mails).toHaveLength(1);
      expect(await db.alertEmail.count()).toBe(1);
    });

    it.each(['refuse', 'cut'] as const)('answers "%s": nobody risks a second email', async (mode) => {
      const n = await add();
      await lose(n.id, ago(6 * MINUTE));
      smtp.mode = mode;
      await mailer.sweep(0);
      await mailer.sweep(0); // a broken line ends the round, and the next one goes on
      const got = smtp.mails.length;
      expect(got).toBe(mode === 'cut' ? 2 : 0);
      smtp.mode = 'ok';
      await mailer.sweep(0);
      expect(smtp.mails).toHaveLength(got);
      expect(await aboutIt(agent, n.id)).toBeNull(); // we do not know that they got it
    });
  });

  describe('confirming an address', () => {
    const tokenIn = (i = -1) => /token=([\w-]+)/.exec(smtp.mails.at(i)!.text)![1];
    let fresh: AuthenticatedUser;
    beforeEach(async () => void (fresh = await person(orgId, Role.ADMIN, null)));

    it('takes a link from an email and a button, which may be pressed twice', async () => {
      expect(await users.getMe(fresh)).toMatchObject({ emailConfirmedAt: null, emailLinkSentAt: null });
      await addresses.sendLink(fresh.userId);
      expect(sentTo()).toEqual([fresh.email]);
      expect(await users.getMe(fresh)).toMatchObject({ emailConfirmedAt: null, emailLinkSentAt: expect.any(Date) });
      // A mail filter may open it first.
      for (let i = 0; i < 2; i++) expect(await addresses.preview(tokenIn())).toEqual({ email: fresh.email, isConfirmed: false });
      expect((await users.getMe(fresh)).emailConfirmedAt).toBeNull();
      expect(await addresses.confirm(tokenIn())).toEqual({ email: fresh.email });
      expect(await addresses.preview(tokenIn())).toEqual({ email: fresh.email, isConfirmed: true });
      const { emailConfirmedAt } = await users.getMe(fresh);
      expect(emailConfirmedAt).toEqual(expect.any(Date));
      await addresses.confirm(tokenIn());
      expect((await users.getMe(fresh)).emailConfirmedAt).toEqual(emailConfirmedAt);
      await addresses.sendLink(fresh.userId); // nothing left to confirm
      expect(smtp.mails).toHaveLength(1);
      expect(JSON.stringify(await db.emailLink.findMany())).not.toContain(tokenIn());
    });

    it('refuses made-up, replaced and old links', async () => {
      await addresses.sendLink(fresh.userId);
      await addresses.sendLink(fresh.userId);
      for (const token of ['made-up', tokenIn(0)]) {
        await expect(addresses.preview(token)).rejects.toThrow('newer one');
        await expect(addresses.confirm(token)).rejects.toThrow('newer one');
      }
      await db.emailLink.updateMany({ data: { expiresAt: ago(SECOND) } });
      await expect(addresses.confirm(tokenIn())).rejects.toThrow('seven days');
      expect(await users.getMe(fresh)).toMatchObject({ emailConfirmedAt: null, emailLinkSentAt: null });
    });

    it.each(['busy', 'refuse', 'cut'] as const)('says so after "%s", and does not take away a link that works', async (mode) => {
      await addresses.sendLink(fresh.userId);
      smtp.mode = mode;
      await expect(addresses.sendLink(fresh.userId)).rejects.toThrow('could not be sent');
      expect(limits.refund).toHaveBeenCalledTimes(mode === 'busy' ? 1 : 0); // an address that is refused counts
      if (mode === 'cut') return expect(await addresses.preview(tokenIn(1))).toMatchObject({ email: fresh.email }); // it may have arrived
      expect((await users.getMe(fresh)).emailLinkSentAt).toEqual(expect.any(Date));
      expect(await addresses.confirm(tokenIn(0))).toEqual({ email: fresh.email });
    });

    it('says so when no email went out, without the address in the log', async () => {
      smtp.mode = 'refuse';
      await expect(addresses.sendLink(fresh.userId)).rejects.toThrow('could not be sent');
      expect(jest.mocked(Logger.prototype.error).mock.calls.flat().join()).toMatch(/not sent: 550$/);
      expect((await users.getMe(fresh)).emailLinkSentAt).toBeNull();
      env.ALERT_EMAILS_ENABLED = false;
      await expect(addresses.sendLink(fresh.userId)).rejects.toThrow('not available');
      limits.hit.mockRejectedValueOnce(new Error('429'));
      env.ALERT_EMAILS_ENABLED = true;
      smtp.mode = 'ok';
      await expect(addresses.sendLink(fresh.userId)).rejects.toThrow('429');
      expect(smtp.mails).toEqual([]);
    });

    it('starts by itself for whoever joins, but not while the switch is off, and says what they will get', async () => {
      const first = (user: AuthenticatedUser) => addresses.sendFirst({ id: user.userId });
      env.ALERT_EMAILS_ENABLED = false;
      first(fresh);
      env.ALERT_EMAILS_ENABLED = true;
      const joined = await person(orgId, Role.AGENT, null);
      const received = new Promise<void>((done) => (smtp.onMail = () => void (smtp.mails.length === 2 && done())));
      first(joined);
      first(fresh);
      await received;
      const text = (to: string) => smtp.mails.find((m) => m.to === to)!.text;
      expect(text(joined.email)).toContain('can email you when you are away and customers wait for an answer.');
      expect(text(fresh.email)).toContain('customers wait for an answer, and when one of your WhatsApp numbers stops working.');
    });

    it('is done by a new password too, because that link came in an email', async () => {
      const resets = new PasswordResetService(db as never, limits as never, { revoke: jest.fn() } as never, mail, config, { add: jest.fn() } as never);
      await db.user.update({ where: { id: fresh.userId }, data: { passwordHash: await argon2.hash('old') } });
      await resets.sendLink(fresh.email);
      await resets.reset({ token: tokenIn(), password: 'a new one' }, '203.0.113.7');
      expect((await users.getMe(fresh)).emailConfirmedAt).toEqual(expect.any(Date));
    });

    it('is forgotten with the account', async () => {
      await addresses.sendLink(fresh.userId);
      await db.alertEmail.create({ data: { event: 'x', userId: fresh.userId, organizationId: orgId } });
      const chat = await add();
      const contact = await db.contact.create({ data: { organizationId: orgId, waId: '1555000999' } });
      const { id } = await db.conversation.create({ data: { organizationId: orgId, whatsappNumberId: chat.id, contactId: contact.id } });
      await db.conversationNote.create({ data: { organizationId: orgId, conversationId: id, authorId: fresh.userId, text: 'Note' } });
      await db.membership.delete({ where: { id: fresh.membershipId } });
      await db.user.update({ where: { id: fresh.userId }, data: { emailConfirmedAt: new Date() } });
      await db.$transaction((tx) => closeAccount(tx, fresh.userId));
      expect(await db.user.findUnique({ where: { id: fresh.userId } })).toMatchObject({ emailConfirmedAt: null });
      expect([await db.emailLink.count(), await db.alertEmail.count()]).toEqual([0, 0]);
    });
  });

  it('writes down when somebody was last active, on any device, and their time zone', async () => {
    const seen = () => db.membership.findUniqueOrThrow({ where: { id: agent.membershipId } });
    await users.noteActivity(agent, 'Asia/Karachi');
    const first = await seen();
    expect(first).toMatchObject({ timeZone: 'Asia/Karachi', lastActiveAt: expect.any(Date) });
    await users.noteActivity(agent, 'Europe/Paris'); // another tab, a moment later
    expect(await seen()).toEqual(first);
    await db.membership.update({ where: { id: agent.membershipId }, data: { lastActiveAt: ago(MINUTE) } });
    await users.noteActivity(agent, 'Not/AZone');
    const next = await seen();
    expect(next.timeZone).toBe('Asia/Karachi');
    expect(next.lastActiveAt!.getTime()).toBeGreaterThan(Date.now() - 5000);
  });
});
