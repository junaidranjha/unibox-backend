import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LinkedCause, Role, type NumberOutage, type WhatsAppNumber } from '@prisma/client';
import type { Env } from 'src/config/env.schema';
import { AlertMailer, type AlertDue, type AlertSource } from 'src/mail/alert-mailer';
import { alertEmailsOn, type Mail } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { clearName, lostNumberEmail } from './number-email';
import { Cause, causeOf, FAILED_TEST, isOut, notExpired, UNDO_MS } from './number-outages';

const MINUTE = 60_000;
/** Many numbers come back by themselves within minutes. */
const WAIT_MS = 5 * MINUTE;
/** Whoever answered may still take it back. */
const AFTER_TEST_MS = UNDO_MS + 5000;
/** After that it is no news. Numbers that were lost before these emails were switched on cause none. */
const NEWS_MS = 24 * 60 * MINUTE;
/** An email that is this late may never come, so nobody is told that it will. */
const LATE_MS = 3 * MINUTE;

/** One thing to tell people once. */
interface Loss {
  key: string;
  /** When emails about it go out. */
  at: Date;
  testedAt?: Date;
}
type Outage = Pick<NumberOutage, 'id' | 'organizationId' | 'whatsappNumberId' | 'cause' | 'linkedCause' | 'startedAt'>;
interface Due extends AlertDue {
  outage: NumberOutage & { whatsappNumber: WhatsAppNumber };
  testedAt?: Date;
  person: { email: string; timeZone: string | null };
}

export interface OutageEmail {
  at: Date;
  isSent: boolean;
  userIds: string[];
}

/**
 * Tells owners and admins by email that a number stopped working: five minutes after a loss, if it is not
 * back by then, and after a test message that got lost.
 */
@Injectable()
export class NumberEmailsService implements AlertSource<Due> {
  readonly isUrgent = true;

  constructor(
    private readonly prisma: PrismaService,
    mailer: AlertMailer,
    private readonly config: ConfigService<Env, true>,
    private readonly realtime: RealtimeGateway,
  ) {
    mailer.add(this);
  }

  /** Everybody who should have an email about a number that does not work now, sent already or not. */
  async due(only: { outageId?: string; userId?: string } = {}): Promise<Due[]> {
    const found = await this.prisma.numberOutage.findMany({
      where: {
        id: only.outageId,
        endedAt: null,
        whatsappNumber: { isActive: true },
        AND: [notExpired(), { OR: [{ linkedCause: null }, { linkedCause: { not: LinkedCause.UNPROVEN } }] }],
      },
      include: { whatsappNumber: true },
      orderBy: { startedAt: 'asc' },
    });
    const outages = found.filter((o) => isOut(o.whatsappNumber, o));
    if (outages.length === 0) return [];
    const events = await this.eventsOf(outages);
    const managers = await this.managersOf(outages.map((o) => o.organizationId), only.userId);
    return outages.flatMap((outage) => {
      const event = events.get(outage.id);
      const age = event ? Date.now() - event.at.getTime() : -1;
      if (!event || age < 0 || age > NEWS_MS) return [];
      return managers
        .filter((m) => m.organizationId === outage.organizationId && isTold(m, event))
        .map(({ organizationId, userId, user, timeZone }) => ({
          event: event.key,
          userId,
          organizationId,
          outage,
          testedAt: event.testedAt,
          person: { email: user.email, timeZone },
        }));
    });
  }

  /** A loss, and the first test since the last message that got lost. What repeats either is no news. */
  private async eventsOf(outages: Outage[]): Promise<Map<string, Loss>> {
    const tested = outages.filter((o) => o.linkedCause === Cause.TEST).map((o) => o.whatsappNumberId);
    const failed = tested.length
      ? await this.prisma.numberTest.findMany({
          where: { whatsappNumberId: { in: tested }, ...FAILED_TEST },
          orderBy: { sentAt: 'asc' },
        })
      : [];
    return new Map(
      outages.flatMap((o): [string, Loss][] => {
        if (o.linkedCause === Cause.UNPROVEN) return [];
        if (o.linkedCause !== Cause.TEST) {
          return [[o.id, { key: `${o.id}:${causeOf(o)}`, at: new Date(o.startedAt.getTime() + WAIT_MS) }]];
        }
        const tests = failed.filter((t) => t.whatsappNumberId === o.whatsappNumberId);
        const last = tests.at(-1);
        if (!last?.answeredAt) return [];
        const at = new Date(last.answeredAt.getTime() + AFTER_TEST_MS);
        return [[o.id, { key: `test:${tests[0].id}`, at, testedAt: last.sentAt }]];
      }),
    );
  }

  private managersOf(organizationIds: string[], userId?: string) {
    return this.prisma.membership.findMany({
      where: {
        organizationId: { in: [...new Set(organizationIds)] },
        userId,
        role: { in: [Role.OWNER, Role.ADMIN] },
        user: { emailConfirmedAt: { not: null } },
      },
      select: {
        organizationId: true,
        userId: true,
        timeZone: true,
        user: { select: { email: true, emailConfirmedAt: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  private claimsOf(events: string[]) {
    return this.prisma.alertEmail.findMany({ where: { event: { in: [...new Set(events)] } } });
  }

  /** It may work again, or this person may have left. */
  async compose({ event, userId, organizationId, outage: { id } }: Due): Promise<Mail | null> {
    const now = (await this.due({ outageId: id, userId })).find((d) => d.event === event);
    if (!now) return null;
    const { outage, testedAt, person } = now;
    const [numbers, members] = await Promise.all([
      this.prisma.whatsAppNumber.findMany({ where: { organizationId }, select: { id: true, displayName: true } }),
      this.prisma.membership.count({ where: { organizationId } }),
    ]);
    return lostNumberEmail({
      number: outage.whatsappNumber,
      name: clearName(outage.whatsappNumber, numbers),
      outage,
      testedAt,
      to: person.email,
      timeZone: person.timeZone,
      isAlone: members === 1,
      isQrOn: this.config.get('UNOFFICIAL_ENABLED', { infer: true }),
      frontendUrl: this.config.get('FRONTEND_URL', { infer: true }),
    });
  }

  async sent({ organizationId, outage }: Due): Promise<void> {
    this.realtime.emitNumberUpdated(organizationId, outage.whatsappNumberId);
  }

  /** Who got an email about each of these outages of one workspace, or gets one soon. For people to see. */
  async about(outages: Outage[]): Promise<Map<string, OutageEmail>> {
    if (outages.length === 0 || !alertEmailsOn(this.config)) return new Map();
    const events = await this.eventsOf(outages);
    const [managers, claims] = await Promise.all([
      this.managersOf(outages.map((o) => o.organizationId)),
      this.claimsOf([...events.values()].map((e) => e.key)),
    ]);
    return new Map(
      outages.flatMap((o): [string, OutageEmail][] => {
        const event = events.get(o.id);
        if (!event) return [];
        const own = claims.filter((c) => c.event === event.key);
        const sent = own.filter((c) => c.sentAt && managers.some((m) => m.userId === c.userId));
        if (sent.length > 0) {
          const at = new Date(Math.min(...sent.map((c) => c.sentAt!.getTime())));
          return [[o.id, { at, isSent: true, userIds: sent.map((c) => c.userId) }]];
        }
        const next = managers.filter((m) => isTold(m, event) && !own.some((c) => c.userId === m.userId));
        if (next.length === 0 || Date.now() > event.at.getTime() + LATE_MS) return [];
        return [[o.id, { at: event.at, isSent: false, userIds: next.map((m) => m.userId) }]];
      }),
    );
  }
}

/** Whoever confirms their address later is in the app then, and sees it there. */
const isTold = ({ user }: { user: { emailConfirmedAt: Date | null } }, event: Loss): boolean =>
  !!user.emailConfirmedAt && user.emailConfirmedAt <= event.at;
