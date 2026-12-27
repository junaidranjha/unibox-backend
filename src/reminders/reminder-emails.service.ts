import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { ALERT_DEFAULTS, isQuiet } from 'src/alerts/quiet-hours';
import type { Env } from 'src/config/env.schema';
import { reminderEmails } from 'src/conversations/reminder';
import { AlertMailer, type AlertDue, type AlertSource } from 'src/mail/alert-mailer';
import type { Mail } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { clearName } from 'src/whatsapp-numbers/number-email';
import { reminderEmail } from './reminder-email';

const MINUTE = 60_000;
/** Whoever does nothing in the app this long after we told them there is not in it. */
const AWAY_MS = 5 * MINUTE;
/** Older ones are no news, such as when emails are switched on only now. */
const NEWS_MS = 24 * 60 * MINUTE;

const CHAT = {
  assignment: {
    include: {
      conversation: { select: { whatsappNumber: { select: { id: true, displayName: true, displayPhone: true, hours: true } } } },
    },
  },
} satisfies Prisma.ReminderInclude;
type Told = Prisma.ReminderGetPayload<{ include: typeof CHAT }>;
interface Due extends AlertDue {
  conversationId: string;
}

/** By email, when somebody is away as the time comes that they chose for a chat, and has not opened it. */
@Injectable()
export class ReminderEmailsService implements AlertSource<Due> {
  readonly isUrgent = true;

  constructor(
    private readonly prisma: PrismaService,
    mailer: AlertMailer,
    private readonly config: ConfigService<Env, true>,
  ) {
    mailer.add(this);
  }

  async due(): Promise<Due[]> {
    const due: Due[] = [];
    for (const reminder of await this.told()) {
      if (await this.personAway(reminder)) due.push(dueOf(reminder));
    }
    return due;
  }

  async compose({ conversationId, event }: Due): Promise<Mail | null> {
    const [reminder] = await this.told(conversationId);
    if (!reminder || dueOf(reminder).event !== event) return null; // opened, or moved to another time
    const person = await this.personAway(reminder);
    if (!person) return null;
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: { organizationId: reminder.organizationId },
      select: { id: true, displayName: true },
    });
    return reminderEmail({
      to: person.user.email,
      name: clearName(reminder.assignment.conversation.whatsappNumber, numbers),
      conversationId,
      at: reminder.at,
      setAt: reminder.setAt,
      timeZone: person.timeZone,
      frontendUrl: this.config.get('FRONTEND_URL', { infer: true }),
    });
  }

  async sent({ conversationId, event }: Due): Promise<void> {
    await this.prisma.alertEmail.deleteMany({ where: { event: { startsWith: reminderEmails(conversationId), not: event } } });
  }

  private told(conversationId?: string): Promise<Told[]> {
    return this.prisma.reminder.findMany({
      where: { conversationId, returnedAt: { not: null }, toldAt: { gt: new Date(Date.now() - NEWS_MS) } },
      include: CHAT,
      orderBy: { at: 'asc' },
    });
  }

  /** Null when they are here, or we may not email them about this number now. */
  private async personAway({ organizationId, userId, toldAt, assignment }: Told) {
    const { id: whatsappNumberId, hours } = assignment.conversation.whatsappNumber;
    const person = await this.prisma.membership.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      include: { user: { select: { email: true, emailConfirmedAt: true } }, numberAlerts: { where: { whatsappNumberId } } },
    });
    if (!person?.user.emailConfirmedAt) return null;
    const { lastActiveAt } = person;
    if (lastActiveAt && (lastActiveAt >= toldAt! || Date.now() - lastActiveAt.getTime() < AWAY_MS)) return null;
    const alert = person.numberAlerts[0] ?? ALERT_DEFAULTS;
    return alert.email && !isQuiet(alert, person.timeZone, new Date(), hours) ? person : null;
  }
}

/** Once for each time that somebody set it. */
const dueOf = ({ conversationId, organizationId, userId, setAt }: Told): Due => ({
  event: `${reminderEmails(conversationId)}${setAt.getTime()}`,
  organizationId,
  userId,
  conversationId,
});
