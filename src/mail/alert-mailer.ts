import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import { alertEmailsOn, certainlyNotSent, mailProblem, MailService, type Mail, type MailError } from './mail.service';

const MINUTE = 60_000;
/** The mail server said "not now". */
const RETRY_MS = 5 * MINUTE;
/** Mail servers limit how fast we may send. */
const PAUSE_MS = 500;

/** One email for one person. `event` names what happened, and they hear of it once. */
export interface AlertDue {
  event: string;
  userId: string;
  organizationId: string;
}

/** One kind of alert. It only says who should have an email now; claiming and sending is done here for all. */
export interface AlertSource<T extends AlertDue = AlertDue> {
  /** Its emails go before those of the others. */
  isUrgent?: boolean;
  /** Everybody who should have one now, sent already or not. */
  due(): Promise<T[]>;
  /** Asked again right before sending, because others were sent meanwhile. Null: no longer wanted. */
  compose(one: T): Promise<Mail | null>;
  /** `at` is when it was put together. */
  sent?(one: T, at: Date): Promise<void>;
}

/**
 * Sends alerts by email. Nothing is planned when something happens: every minute each source looks at what is
 * wrong now. An `AlertEmail` row is written before sending, so nobody gets the same email twice, also with
 * several servers. When it certainly did not go out, we try again later. When we cannot know, because the line
 * broke or our server stopped in the middle of sending, that one is lost.
 */
@Injectable()
export class AlertMailer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AlertMailer.name);
  private readonly sources: AlertSource[] = [];
  private timer?: NodeJS.Timeout;
  private isSweeping = false;
  private isStopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  add<T extends AlertDue>(source: AlertSource<T>): void {
    // Each source only ever gets back what it gave.
    this.sources[source.isUrgent ? 'unshift' : 'push'](source as unknown as AlertSource);
  }

  onApplicationBootstrap(): void {
    if (alertEmailsOn(this.config)) this.timer = setInterval(() => void this.sweep(), MINUTE);
  }

  onModuleDestroy(): void {
    this.isStopping = true; // the other server, or the next one, takes the rest
    clearInterval(this.timer);
  }

  async sweep(pauseMs = PAUSE_MS): Promise<void> {
    if (this.isSweeping || !alertEmailsOn(this.config)) return;
    this.isSweeping = true;
    try {
      const due = await this.unclaimed(await this.look());
      // Nothing is claimed while the mail server is down, so nothing is lost: we look again in a minute.
      if (due.length === 0 || !(await this.mail.isUp())) return;
      for (const [i, { source, one }] of due.entries()) {
        if (i > 0) await sleep(pauseMs);
        if (this.isStopping || !(await this.send(source, one))) return;
      }
    } catch (err) {
      this.logger.error(`Alerts not sent: ${(err as Error).message}`);
    } finally {
      this.isSweeping = false;
    }
  }

  private async look(): Promise<{ source: AlertSource; one: AlertDue }[]> {
    const due = [];
    for (const source of this.sources) {
      try {
        due.push(...(await source.due()).map((one) => ({ source, one })));
      } catch (err) {
        // Trouble with one kind must not stop the others.
        this.logger.error(`Alerts of one kind not looked up: ${(err as Error).message}`);
      }
    }
    return due;
  }

  private async unclaimed<T extends { one: AlertDue }>(due: T[]): Promise<T[]> {
    if (due.length === 0) return [];
    const events = [...new Set(due.map((d) => d.one.event))];
    const claims = await this.prisma.alertEmail.findMany({ where: { event: { in: events } } });
    // New ones first, then what has waited longest: an email that is refused again and again holds up no other.
    const waits = due.map((d) => {
      const claim = claims.find((c) => c.event === d.one.event && c.userId === d.one.userId);
      return { due: d, retryAt: claim ? (claim.retryAt?.getTime() ?? Infinity) : 0 };
    });
    return waits.filter((w) => w.retryAt <= Date.now()).sort((a, b) => a.retryAt - b.retryAt).map((w) => w.due);
  }

  /** False when the mail server has trouble. Then nothing more is claimed, and the next round looks whether it is up. */
  private async send(source: AlertSource, one: AlertDue): Promise<boolean> {
    const where = { event: one.event, userId: one.userId };
    if (!(await this.claim(where, one.organizationId))) return true; // another server sends it
    const at = new Date();
    const mail = await source.compose(one);
    if (!mail) {
      await this.prisma.alertEmail.deleteMany({ where });
      return true;
    }
    try {
      await this.mail.send(mail);
    } catch (err) {
      const problem = err as MailError;
      const isLater = certainlyNotSent(problem);
      if (isLater) await this.prisma.alertEmail.updateMany({ where, data: { retryAt: new Date(Date.now() + RETRY_MS) } });
      // Without an answer it may have gone out all the same. An address that is refused never gets it.
      this.logger.error(`Email ${one.event} to user ${one.userId} not sent, ${isLater ? 'trying again later' : 'given up'}: ${mailProblem(problem)}`);
      return problem.command === 'RCPT TO'; // only about this person
    }
    await this.prisma.alertEmail.updateMany({ where, data: { sentAt: new Date() } });
    await source.sent?.(one, at);
    return true;
  }

  private async claim(where: { event: string; userId: string }, organizationId: string): Promise<boolean> {
    const fresh = await this.prisma.alertEmail.createMany({ data: { ...where, organizationId }, skipDuplicates: true });
    if (fresh.count > 0) return true;
    const again = await this.prisma.alertEmail.updateMany({
      where: { ...where, sentAt: null, retryAt: { lte: new Date() } },
      data: { retryAt: null, claimedAt: new Date() },
    });
    return again.count > 0;
  }
}
