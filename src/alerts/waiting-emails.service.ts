import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, Role } from '@prisma/client';
import type { Env } from 'src/config/env.schema';
import { canViewConversation } from 'src/conversations/conversation-visibility';
import { AlertMailer, type AlertDue, type AlertSource } from 'src/mail/alert-mailer';
import type { Mail } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { clearName } from 'src/whatsapp-numbers/number-email';
import { ALERT_DEFAULTS, isQuiet, type Alert } from './quiet-hours';
import { waitingEmail } from './waiting-email';

const MINUTE = 60_000;
/** What people can choose, in minutes. */
export const EMAIL_AFTER = [15, 30, 60];
const SHORTEST = Math.min(...EMAIL_AFTER);

interface Person {
  membershipId: string;
  organizationId: string;
  userId: string;
  role: Role;
  email: string;
  timeZone: string | null;
  lastActiveAt: Date | null;
  emailAfter: number;
  /** Customers who waited before this are no news: from then on we could email this person. */
  since: Date;
  waitingEmailAt: Date | null;
  /** The chats that were in that email. */
  told: Set<string>;
  alertOf: (whatsappNumberId: string) => Alert;
}
interface Chat {
  id: string;
  waitingSince: Date;
  contactId: string;
  whatsappNumberId: string;
  assigneeId: string | null;
  assignedAt: Date | null;
  staff: string[];
}
interface Due extends AlertDue {
  membershipId: string;
  /** What the email is about, once it is put together. */
  chatIds?: string[];
}

/**
 * Tells somebody who is away by email that customers wait: in their own chats and in those nobody has taken.
 * One email for all numbers, then no more until they are back. In quiet hours nothing goes out. Whoever wrote
 * then is in the email after them.
 */
@Injectable()
export class WaitingEmailsService implements AlertSource<Due> {
  constructor(
    private readonly prisma: PrismaService,
    mailer: AlertMailer,
    private readonly config: ConfigService<Env, true>,
  ) {
    mailer.add(this);
  }

  async due(): Promise<Due[]> {
    // Customers who waited before alerts existed, or before somebody joined, cause no emails.
    await this.prisma.membership.updateMany({ where: { alertsSince: null }, data: { alertsSince: new Date() } });
    await this.forgetTaken();
    const people = await this.awayPeople();
    if (people.length === 0) return [];
    const chats = await this.waitingChats([...new Set(people.map((p) => p.organizationId))], {
      ...isAfter(new Date(Math.min(...people.map((p) => p.since.getTime())))),
      waitingSince: { lte: new Date(Date.now() - Math.min(...people.map((p) => p.emailAfter)) * MINUTE) },
    });
    return people
      .filter((p) => this.toldAbout(p, chats.get(p.organizationId)).some((c) => isNews(p, c)))
      .map(({ organizationId, userId, membershipId, lastActiveAt }) => ({
        event: `${eventsOf(membershipId)}${lastActiveAt?.getTime() ?? 'never'}`, // once for each time they are away
        organizationId,
        userId,
        membershipId,
      }));
  }

  async compose(due: Due): Promise<Mail | null> {
    const { membershipId, organizationId } = due;
    const [person] = await this.awayPeople(membershipId);
    if (!person) return null;
    const all = await this.waitingChats([organizationId]);
    const chats = this.toldAbout(person, all.get(organizationId));
    if (!chats.some((c) => isNews(person, c))) return null;
    due.chatIds = chats.map((c) => c.id);
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: { organizationId },
      select: { id: true, displayName: true, displayPhone: true },
    });
    const customers = (some: Chat[]): number => new Set(some.map((c) => c.contactId)).size;
    return waitingEmail({
      to: person.email,
      total: customers(chats),
      numbers: numbers.flatMap((n) => {
        const own = chats.filter((c) => c.whatsappNumberId === n.id);
        if (own.length === 0) return [];
        const since = new Date(Math.min(...own.map((c) => c.waitingSince.getTime())));
        return [{ name: clearName(n, numbers), customers: customers(own), since }];
      }),
      away: person.emailAfter,
      timeZone: person.timeZone,
      frontendUrl: this.config.get('FRONTEND_URL', { infer: true }),
    });
  }

  async sent({ membershipId, event, chatIds }: Due, at: Date): Promise<void> {
    await this.prisma.membership.updateMany({ where: { id: membershipId }, data: { waitingEmailAt: at, waitingEmailChats: chatIds } });
    // Earlier times away are over for good.
    await this.prisma.alertEmail.deleteMany({ where: { event: { startsWith: eventsOf(membershipId), not: event } } });
  }

  /** Who has a chat looks after it. If it is given back, whoever was told about it before is told again. */
  private async forgetTaken(): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "Membership" m SET "waitingEmailChats" = ARRAY(
        SELECT chat FROM unnest(m."waitingEmailChats") chat WHERE NOT EXISTS (
          SELECT 1 FROM "ConversationAssignment" a WHERE a."conversationId" = chat AND a."userId" <> m."userId"))
      WHERE EXISTS (
        SELECT 1 FROM "ConversationAssignment" a
        WHERE a."conversationId" = ANY(m."waitingEmailChats") AND a."userId" <> m."userId")`;
  }

  /** Everybody we may email who has not used the app for as long as they chose, on any device. */
  private async awayPeople(membershipId?: string): Promise<Person[]> {
    const people = await this.prisma.membership.findMany({
      where: {
        id: membershipId,
        user: { emailConfirmedAt: { not: null } },
        OR: [{ lastActiveAt: null }, { lastActiveAt: { lte: new Date(Date.now() - SHORTEST * MINUTE) } }],
      },
      include: { user: { select: { email: true, emailConfirmedAt: true } }, numberAlerts: true },
      orderBy: { createdAt: 'asc' },
    });
    return people.flatMap(({ id, user, numberAlerts, alertsSince, waitingEmailChats, ...m }): Person[] => {
      const isAway = !m.lastActiveAt || Date.now() - m.lastActiveAt.getTime() >= m.emailAfter * MINUTE;
      const wasTold = !!m.waitingEmailAt && (!m.lastActiveAt || m.waitingEmailAt >= m.lastActiveAt);
      if (!isAway || wasTold || !alertsSince || !user.emailConfirmedAt) return [];
      const since = Math.max(alertsSince.getTime(), user.emailConfirmedAt.getTime());
      return [{
        ...m,
        membershipId: id,
        email: user.email,
        since: new Date(since),
        told: new Set(waitingEmailChats),
        alertOf: (numberId) => numberAlerts.find((a) => a.whatsappNumberId === numberId) ?? ALERT_DEFAULTS,
      }];
    });
  }

  /** By workspace. */
  private async waitingChats(organizationIds: string[], more: Prisma.ConversationWhereInput = {}): Promise<Map<string, Chat[]>> {
    const organizationId = { in: organizationIds };
    const [rows, staff] = await Promise.all([
      this.prisma.conversation.findMany({
        where: { AND: [more, { organizationId, waitingSince: { not: null }, whatsappNumber: { isActive: true } }] },
        select: {
          id: true,
          organizationId: true,
          waitingSince: true,
          contactId: true,
          whatsappNumberId: true,
          assignment: { select: { userId: true, assignedAt: true } },
        },
      }),
      this.prisma.numberAssignment.findMany({
        where: { organizationId },
        select: { whatsappNumberId: true, userId: true },
      }),
    ]);
    const staffOf = new Map<string, string[]>();
    for (const s of staff) staffOf.set(s.whatsappNumberId, [...(staffOf.get(s.whatsappNumberId) ?? []), s.userId]);
    const chats = new Map<string, Chat[]>();
    for (const { organizationId, waitingSince, assignment, ...c } of rows) {
      const own = chats.get(organizationId) ?? [];
      own.push({
        ...c,
        waitingSince: waitingSince!,
        assigneeId: assignment?.userId ?? null,
        assignedAt: assignment?.assignedAt ?? null,
        staff: staffOf.get(c.whatsappNumberId) ?? [],
      });
      chats.set(organizationId, own);
    }
    return chats;
  }

  /** Chats this person sees, that are theirs or nobody's, on numbers that may email them now. */
  private toldAbout(person: Person, chats: Chat[] = []): Chat[] {
    const now = new Date();
    const isOn = new Map<string, boolean>();
    return chats.filter(({ whatsappNumberId: id, assigneeId, staff }) => {
      if (assigneeId && assigneeId !== person.userId) return false;
      if (!canViewConversation(person, { assigneeId, isNumberStaff: staff.includes(person.userId) })) return false;
      if (!isOn.has(id)) {
        const alert = person.alertOf(id);
        isOn.set(id, alert.email && !isQuiet(alert, person.timeZone, now));
      }
      return isOn.get(id);
    });
  }
}

/** A person's emails begin alike. */
const eventsOf = (membershipId: string): string => `waiting:${membershipId}:`;

/** They began to wait after that moment, or the chat was given to somebody then. */
const isAfter = (from: Date): Prisma.ConversationWhereInput => ({
  OR: [{ waitingSince: { gt: from } }, { assignment: { assignedAt: { gt: from } } }],
});

/**
 * Long enough, and not in the last email. A chat can have been missing there because it was quiet, because
 * somebody else had it then, or because its message reached us late.
 */
function isNews(p: Person, { id, waitingSince, assignedAt }: Chat): boolean {
  const began = (from: Date): boolean => waitingSince > from || (!!assignedAt && assignedAt > from);
  if (Date.now() - waitingSince.getTime() < p.emailAfter * MINUTE || !began(p.since)) return false;
  return !p.waitingEmailAt || began(p.waitingEmailAt) || !p.told.has(id);
}
