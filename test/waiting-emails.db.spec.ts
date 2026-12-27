import { Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, Role, type Prisma } from '@prisma/client';
import { AlertsService } from 'src/alerts/alerts.service';
import type { QuietDay } from 'src/alerts/quiet-hours';
import { WaitingEmailsService } from 'src/alerts/waiting-emails.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { AlertMailer } from 'src/mail/alert-mailer';
import { MailService } from 'src/mail/mail.service';
import { UsersService } from 'src/users/users.service';
import { FakeSmtp } from './fixtures/fake-smtp';
import { databaseSuite, testDatabaseUrl } from './test-database';

const WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: false, from: '09:00', to: '18:00', from2: null, to2: null }));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

databaseSuite('emails about waiting customers', () => {
  const smtp = new FakeSmtp();
  const env: Partial<Env> = {
    NODE_ENV: 'test', ALERT_EMAILS_ENABLED: true, SMTP_HOST: '127.0.0.1', MAIL_FROM: 'app@here.test', FRONTEND_URL: 'https://app.test',
  };
  const config = { get: (key: keyof Env) => env[key] ?? '' } as never;
  let db: PrismaClient;
  let mail: MailService;
  let mailer: AlertMailer;
  let otherServer: AlertMailer;
  let alerts: AlertsService;
  let users: UsersService;

  let orgId: string;
  let owner: AuthenticatedUser;
  let sara: AuthenticatedUser; // works on `sales`
  let omar: AuthenticatedUser; // works on `support`
  let sales: string;
  let support: string;
  let serial = Date.now();

  const organization = async () => (await db.organization.create({ data: { name: 'O', slug: `w${++serial}` } })).id;
  /** Somebody who has been away for a while, and could have been emailed for a month. */
  const person = async (organizationId: string, role: Role, more: Prisma.MembershipUncheckedUpdateInput = {}) => {
    const email = `w${++serial}@example.test`;
    const user = await db.user.create({ data: { email, name: `Person ${role}`, passwordHash: 'x', emailConfirmedAt: ago(30 * DAY) } });
    const { id: membershipId } = await db.membership.create({ data: { organizationId, userId: user.id, role, timeZone: 'UTC' } });
    await db.membership.update({ where: { id: membershipId }, data: { lastActiveAt: ago(2 * HOUR), alertsSince: ago(30 * DAY), ...more } });
    return { userId: user.id, email, organizationId, role, membershipId } as AuthenticatedUser;
  };
  const change = (who: AuthenticatedUser, data: Prisma.MembershipUncheckedUpdateInput) => db.membership.update({ where: { id: who.membershipId }, data });
  const number = async (displayName: string, staff: AuthenticatedUser[], organizationId = orgId) =>
    (await db.whatsAppNumber.create({
      data: {
        organizationId, displayName, phoneNumberId: `9${++serial}`, displayPhone: '+442079460011', accessToken: 't',
        assignments: { create: staff.map(({ userId }) => ({ organizationId, userId })) },
      },
    })).id;
  const chat = async (whatsappNumberId: string, waitingFor: number | null, more: { by?: AuthenticatedUser; assignedFor?: number; contactId?: string; organizationId?: string } = {}) => {
    const organizationId = more.organizationId ?? orgId;
    const contactId = more.contactId ?? (await db.contact.create({ data: { organizationId, waId: `49${++serial}`, profileName: 'Hannah Weiss' } })).id;
    return db.conversation.create({
      data: {
        organizationId, whatsappNumberId, contactId, waitingSince: waitingFor === null ? null : ago(waitingFor), lastMessagePreview: 'Is the garden free?',
        ...(more.by && { assignment: { create: { organizationId, userId: more.by.userId, assignedAt: ago(more.assignedFor ?? waitingFor ?? 0) } } }),
      },
    });
  };
  const sweep = () => mailer.sweep(0);
  const sentTo = () => smtp.mails.map((m) => m.to).sort();
  const only = (who: AuthenticatedUser) => smtp.mails.filter((m) => m.to === who.email);
  /** Back in the app for a moment, that long ago. */
  const wasBack = (who: AuthenticatedUser, before: number) => change(who, { lastActiveAt: ago(before) });
  const allWeek = (day: Partial<QuietDay> = {}) =>
    [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day: d, all: true, until: '08:00', from: '20:00', to: '08:00', ...day }));
  /** Closed every day, or back to always open. */
  const close = (whatsappNumberId: string, isOn = true) =>
    db.numberHours.upsert({
      where: { whatsappNumberId },
      create: { whatsappNumberId, isOn, timeZone: 'Europe/London', week: WEEK, welcomeText: '', awayText: '' },
      update: { isOn },
    });

  const quiet = (who: AuthenticatedUser, whatsappNumberId: string, quietDays = allWeek()) =>
    alerts.saveNumbers(who, [{ whatsappNumberId, email: true, quiet: 'DAYS', quietDays }]);

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation();
    await smtp.start();
    env.SMTP_PORT = smtp.port;
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    mail = new MailService(config);
    const server = () => {
      const one = new AlertMailer(db as never, mail, config);
      new WaitingEmailsService(db as never, one, config);
      return one;
    };
    mailer = server();
    otherServer = server();
    alerts = new AlertsService(db as never);
    users = new UsersService(db as never, {} as never, config, { revoke: jest.fn() } as never, {} as never);
  });
  afterAll(async () => {
    await db.organization.deleteMany();
    await db.user.deleteMany();
    await db.$disconnect();
    await smtp.stop();
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    Object.assign(smtp, { mails: [], mode: 'ok', onMail: undefined });
    env.ALERT_EMAILS_ENABLED = true;
    await db.organization.deleteMany();
    await db.user.deleteMany();
    orgId = await organization();
    owner = await person(orgId, Role.OWNER);
    sara = await person(orgId, Role.AGENT);
    omar = await person(orgId, Role.AGENT);
    sales = await number('Sales', [sara]);
    support = await number('Support', [omar]);
  });

  describe('who gets one', () => {
    it('is told about own chats and those nobody has taken, never about others', async () => {
      await chat(sales, 20 * MINUTE);
      await chat(support, 20 * MINUTE, { by: omar });
      const outsider = await person(await organization(), Role.OWNER);
      await sweep();
      expect(sentTo()).toEqual([owner.email, sara.email, omar.email].sort());
      expect(only(owner)[0].text).toContain('Sales: 1 customer,'); // not the one that Omar has
      expect(only(owner)[0].text).not.toContain('Support');
      expect(only(omar)[0].text).toContain('Support: 1 customer,');
      expect(only(omar)[0].text).not.toContain('Sales');
      expect(only(outsider)).toEqual([]);
    });

    it('is asked for again right before sending: taken, answered, removed, back', async () => {
      await chat(sales, 20 * MINUTE);
      smtp.onMail = async () => {
        smtp.onMail = undefined;
        await db.numberAssignment.deleteMany({ where: { userId: sara.userId } }); // no longer works on that number
      };
      await sweep();
      expect(sentTo()).toEqual([owner.email]);

      smtp.mails = [];
      await wasBack(owner, HOUR);
      await db.conversation.updateMany({ data: { waitingSince: null } });
      const second = await chat(support, 16 * MINUTE);
      const admin = await person(orgId, Role.ADMIN);
      smtp.onMail = async () => {
        smtp.onMail = undefined;
        await db.conversation.update({ where: { id: second.id }, data: { waitingSince: null } });
      };
      await sweep();
      expect(smtp.mails).toHaveLength(1);
      expect([owner.email, omar.email, admin.email]).toContain(smtp.mails[0].to);
    });

    it('is nobody who left, has not confirmed the address, or is in the app', async () => {
      await chat(sales, 20 * MINUTE);
      await db.user.update({ where: { id: owner.userId }, data: { emailConfirmedAt: null } });
      await users.removeMember(owner, sara.membershipId);
      const busy = await person(orgId, Role.ADMIN, { lastActiveAt: ago(14 * MINUTE) });
      await sweep();
      expect(smtp.mails).toEqual([]);
      await wasBack(busy, 15 * MINUTE + 1000);
      await sweep();
      expect(sentTo()).toEqual([busy.email]);
    });

    it('is not emailed about a number that is off for them, or turned off for all', async () => {
      await chat(sales, 20 * MINUTE);
      await chat(support, 20 * MINUTE);
      await alerts.saveNumbers(owner, [{ whatsappNumberId: sales, email: false, quiet: 'NEVER', quietDays: [] }]);
      await db.whatsAppNumber.update({ where: { id: support }, data: { isActive: false } });
      await sweep();
      expect(sentTo()).toEqual([sara.email]);
    });
  });

  describe('when', () => {
    it.each([15, 30, 60])('after %s minutes, for the customer and for the person', async (emailAfter) => {
      await alerts.update(sara, { emailAfter });
      await Promise.all([owner, omar].map((p) => wasBack(p, 0)));
      const { id } = await chat(sales, (emailAfter - 1) * MINUTE);
      await sweep();
      await db.conversation.update({ where: { id }, data: { waitingSince: ago(emailAfter * MINUTE + 1000) } });
      await wasBack(sara, (emailAfter - 1) * MINUTE);
      await sweep();
      expect(smtp.mails).toEqual([]);
      await wasBack(sara, emailAfter * MINUTE + 1000);
      await sweep();
      expect(sentTo()).toEqual([sara.email]);
      expect(smtp.mails[0].text).toContain(`You have not used ingeniousTrio for ${emailAfter === 60 ? '1 hour' : `${emailAfter} minutes`} or more.`);
    });

    it('comes once, from one of two servers, until they are back', async () => {
      await Promise.all([owner, omar].map((p) => wasBack(p, 0)));
      await chat(sales, 20 * MINUTE);
      await Promise.all([sweep(), otherServer.sweep(0)]);
      expect(sentTo()).toEqual([sara.email]);
      await chat(sales, 18 * MINUTE);
      await sweep();
      expect(smtp.mails).toHaveLength(1); // one more waits, but they were told to look

      const { waitingEmailAt } = await db.membership.findUniqueOrThrow({ where: { id: sara.membershipId } });
      const later = async (by: number) => {
        // The clock cannot be moved, so everything else is.
        await db.$executeRaw`UPDATE "Conversation" SET "waitingSince" = "waitingSince" - ${by}::float * interval '1 millisecond'`;
        await change(sara, { waitingEmailAt: new Date(waitingEmailAt!.getTime() - by), lastActiveAt: ago(by / 2) });
      };
      await later(3 * HOUR);
      await sweep();
      expect(only(sara)).toHaveLength(2); // back in between, and that one was in no email
      await wasBack(sara, 0);
      await sweep();
      await change(sara, { waitingEmailAt: ago(2 * HOUR), lastActiveAt: ago(HOUR) });
      await sweep();
      expect(only(sara)).toHaveLength(2); // back again, and nobody new waits
      await chat(sales, 16 * MINUTE);
      await sweep();
      expect(only(sara)).toHaveLength(3);
      expect(only(sara)[2].subject).toBe('3 customers are waiting for an answer');
      expect(await db.alertEmail.count({ where: { userId: sara.userId } })).toBe(1); // earlier ones are forgotten
    });

    it('is one for each person, also when the messages of many customers reach us late and all at once', async () => {
      await change(omar, { lastActiveAt: ago(MINUTE) }); // in the app
      for (let i = 0; i < 12; i++) await chat(sales, 5 * HOUR);
      await sweep();
      for (let i = 0; i < 12; i++) await chat(i % 2 ? sales : support, 4 * HOUR); // the next minute brings more
      await Promise.all([sweep(), otherServer.sweep(0)]);
      await sweep();
      expect(sentTo()).toEqual([owner.email, sara.email].sort());
      expect(only(sara)[0].subject).toBe('12 customers are waiting for an answer');
    });

    it('is not caused by whoever waited before alerts, or before the address was confirmed', async () => {
      await chat(sales, 3 * HOUR);
      await change(owner, { alertsSince: null });
      await db.user.update({ where: { id: sara.userId }, data: { emailConfirmedAt: ago(HOUR) } });
      await change(omar, { alertsSince: ago(HOUR) });
      await sweep();
      expect(smtp.mails).toEqual([]);
      expect((await db.membership.findUniqueOrThrow({ where: { id: owner.membershipId } })).alertsSince).not.toBeNull();
      await chat(sales, 20 * MINUTE);
      await sweep();
      expect(sentTo()).toEqual([sara.email]); // `alertsSince` of the owner is now
      expect(smtp.mails[0].subject).toBe('2 customers are waiting for an answer');
    });

    it('is caused by an old chat that was given to them', async () => {
      await Promise.all([owner, omar].map((p) => wasBack(p, 0)));
      await change(sara, { alertsSince: ago(HOUR) });
      await chat(support, 3 * HOUR, { by: sara, assignedFor: 5 * MINUTE });
      await sweep();
      expect(sentTo()).toEqual([sara.email]);
    });

    describe('is caused by an old chat that could not be in the last email', () => {
      beforeEach(() => change(owner, { waitingEmailAt: ago(HOUR), lastActiveAt: ago(40 * MINUTE) }));

      it('because somebody had it then, and gave it back', async () => {
        const { id } = await chat(sales, 3 * HOUR, { by: sara });
        await sweep();
        expect(only(owner)).toEqual([]);
        await db.conversationAssignment.deleteMany({ where: { conversationId: id } });
        await sweep();
        await sweep();
        expect(only(owner)).toHaveLength(1);
      });

      it('because somebody took it after that email, and gave it back', async () => {
        const { id } = await chat(sales, 3 * HOUR);
        await change(owner, { waitingEmailChats: [id, 'another'] });
        await sweep();
        expect(only(owner)).toEqual([]);
        await db.conversationAssignment.create({ data: { organizationId: orgId, conversationId: id, userId: sara.userId } });
        await sweep();
        await db.conversationAssignment.deleteMany({ where: { conversationId: id } });
        await sweep();
        await sweep();
        expect(only(owner)).toHaveLength(1);
      });

      it('because it belonged to somebody who was removed since', async () => {
        await chat(sales, 3 * HOUR, { by: sara });
        await users.removeMember(owner, sara.membershipId);
        await sweep();
        expect(only(owner)).toHaveLength(1);
      });

      it('because its message reached us late', async () => {
        await chat(sales, 3 * HOUR);
        await sweep();
        expect(only(owner)).toHaveLength(1);
      });
    });

    it('never comes in quiet hours, but after them', async () => {
      await Promise.all([owner, omar].map((p) => wasBack(p, 0)));
      await chat(sales, 5 * HOUR);
      await quiet(sara, sales);
      await sweep();
      expect(smtp.mails).toEqual([]);
      await quiet(sara, sales, []);
      await sweep();
      expect(only(sara)).toHaveLength(1);
    });

    it('never comes while the number is closed, for whoever chose that', async () => {
      await wasBack(owner, 0);
      await chat(sales, 5 * HOUR);
      await alerts.saveNumbers(sara, [{ whatsappNumberId: sales, email: true, quiet: 'CLOSED', quietDays: [] }]);
      await close(sales);
      await sweep();
      expect(only(sara)).toEqual([]);
      await close(sales, false);
      await sweep();
      expect(only(sara)).toHaveLength(1);
    });

    it('brings later what one quiet number held back, when another one caused an email', async () => {
      await Promise.all([owner, omar].map((p) => wasBack(p, 0)));
      await db.numberAssignment.create({ data: { organizationId: orgId, whatsappNumberId: support, userId: sara.userId } });
      await chat(sales, 5 * HOUR);
      await chat(support, 5 * HOUR);
      const now = new Date();
      const hour = (h: number) => `${String((now.getUTCHours() + h + 24) % 24).padStart(2, '0')}:00`;
      // Quiet until the hour that has just begun, so it was quiet when the email went out two hours ago.
      await quiet(sara, sales, allWeek({ all: false, from: hour(-4), to: hour(0) }));
      await change(sara, { waitingEmailAt: ago(2 * HOUR), lastActiveAt: ago(HOUR) });
      await sweep();
      expect(only(sara)).toHaveLength(1);
      await db.alertEmail.deleteMany();
      await change(sara, { waitingEmailAt: ago(2 * HOUR), lastActiveAt: ago(HOUR) });
      await sweep();
      expect(only(sara)).toHaveLength(1); // that email had them both
    });

    it('is off with the switch', async () => {
      env.ALERT_EMAILS_ENABLED = false;
      await chat(sales, 20 * MINUTE);
      await sweep();
      expect(smtp.mails).toEqual([]);
    });
  });

  it('says how many customers wait on each number, and no name or message', async () => {
    const twice = await chat(sales, 25 * MINUTE);
    await chat(support, 20 * MINUTE, { contactId: twice.contactId });
    await chat(sales, 5 * MINUTE);
    await sweep();
    const [{ subject, text, html }] = only(owner);
    expect(subject).toBe('2 customers are waiting for an answer'); // one of them wrote to both numbers
    expect(text).toMatch(/Sales: 2 customers, the first since (\d+ \w+, )?\d\d:\d\d\n/);
    expect(text).toMatch(/Support: 1 customer, waiting since /);
    expect(text).toContain('https://app.test/inbox');
    for (const part of [subject, text, html]) expect(part).not.toMatch(/Hannah|Weiss|garden|\b49\d+/);
  });

  it('waits for the mail server, like every alert', async () => {
    await chat(sales, 20 * MINUTE);
    smtp.mode = 'busy';
    await sweep();
    expect(smtp.mails).toEqual([]);
    expect((await db.membership.findUniqueOrThrow({ where: { id: owner.membershipId } })).waitingEmailAt).toBeNull();
    smtp.mode = 'ok';
    await sweep();
    await db.alertEmail.updateMany({ where: { retryAt: { not: null } }, data: { retryAt: ago(1000) } });
    await sweep();
    expect(sentTo()).toEqual([owner.email, sara.email].sort());
  });

  describe('the settings', () => {
    const on = { sound: true, popup: true, email: true, quiet: 'NEVER', quietDays: [] };

    it('are on for every number somebody sees, and only theirs', async () => {
      expect(await alerts.get(sara)).toEqual({ emailAfter: 15, popupText: true, numbers: [{ whatsappNumberId: sales, ...on }] });
      expect((await alerts.get(owner)).numbers.map((n) => n.whatsappNumberId)).toEqual([sales, support]);
      await chat(support, null, { by: sara });
      expect((await alerts.get(sara)).numbers).toHaveLength(2);
      const chosen = { whatsappNumberId: sales, sound: false, popup: false, email: false, quiet: 'DAYS' as const, quietDays: allWeek().slice(0, 2) };
      await alerts.saveNumbers(sara, [chosen]);
      await alerts.update(sara, { emailAfter: 60 });
      await alerts.update(sara, { popupText: false });
      const { sound, popup, ...asBefore } = chosen; // an open page of the version before
      await alerts.saveNumbers(sara, [asBefore]);
      expect(await alerts.get(sara)).toEqual({ emailAfter: 60, popupText: false, numbers: [chosen, { whatsappNumberId: support, ...on }] });
      expect((await alerts.get(owner)).numbers[0]).toEqual({ whatsappNumberId: sales, ...on });
    });

    it('cannot be saved for a number somebody does not see, and then nothing is', async () => {
      const strange = await organization();
      const theirs = await number('Theirs', [], strange);
      const off = (whatsappNumberId: string) => ({ whatsappNumberId, email: false, quiet: 'NEVER' as const, quietDays: [] });
      for (const [who, id] of [[sara, support], [owner, theirs], [owner, 'made-up']] as const) {
        await expect(alerts.saveNumbers(who, [off(sales), off(id)])).rejects.toThrow(NotFoundException);
      }
      expect(await db.numberAlert.count()).toBe(0);
    });

    it('refuse a time that starts and ends at once', async () => {
      await expect(quiet(sara, sales, allWeek({ all: false, from: '08:00' }))).rejects.toThrow('same time');
    });

    it('go with the number and with the person', async () => {
      await quiet(sara, sales);
      await quiet(owner, support);
      await users.removeMember(owner, sara.membershipId);
      await db.whatsAppNumber.delete({ where: { id: support } });
      expect(await db.numberAlert.count()).toBe(0);
    });
  });
});
