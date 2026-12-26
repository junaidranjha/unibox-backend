import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { APP_NAME } from 'src/common/brand';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import type { Env } from 'src/config/env.schema';
import { alertEmailsOn, certainlyNotSent, mailProblem, MailService, type MailError } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { confirmMailLimits } from './auth-limits';
import { hashToken } from './auth.service';

const DAY = 24 * 60 * 60_000;
const LINK_LIFETIME_MS = 7 * DAY;

export interface EmailStatus {
  /** When they confirmed it. Alerts only go to confirmed addresses. */
  emailConfirmedAt: Date | null;
  /** When the newest link that still works was sent. */
  emailLinkSentAt: Date | null;
}

/**
 * Anybody can sign up with somebody else's address, or be invited with a wrong one. So we send alerts to an
 * address only after its owner opened the link in a first email and pressed the button there.
 */
@Injectable()
export class EmailAddressService {
  private readonly logger = new Logger(EmailAddressService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: RateLimitService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async status(userId: string): Promise<EmailStatus> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { emailConfirmedAt: true, emailLink: true },
    });
    const link = user?.emailLink;
    return {
      emailConfirmedAt: user?.emailConfirmedAt ?? null,
      emailLinkSentAt: link && link.expiresAt > new Date() ? link.sentAt : null,
    };
  }

  /** The first link comes by itself. Signing up must not wait for it, or fail. */
  sendFirst(user: { id: string }): void {
    if (!alertEmailsOn(this.config)) return;
    this.sendLink(user.id).catch((err: Error) => this.logger.error(`First link for user ${user.id} not sent: ${err.message}`));
  }

  /** The person waits for the answer, so it says honestly whether the mail server took the email. */
  async sendLink(userId: string): Promise<void> {
    if (!alertEmailsOn(this.config)) throw new ServiceUnavailableException('Emails are not available right now');
    const { email, emailConfirmedAt, _count: manages } = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        email: true,
        emailConfirmedAt: true,
        _count: { select: { memberships: { where: { role: { in: [Role.OWNER, Role.ADMIN] } } } } },
      },
    });
    if (emailConfirmedAt) return;
    await this.limits.hit(confirmMailLimits(userId));
    const token = randomBytes(32).toString('base64url');
    const link = { tokenHash: hashToken(token), expiresAt: new Date(Date.now() + LINK_LIFETIME_MS), sentAt: null };
    const before = await this.prisma.emailLink.findUnique({ where: { userId } });
    await this.prisma.emailLink.upsert({ where: { userId }, create: { userId, ...link }, update: link });
    try {
      await this.mail.send({
        to: email,
        subject: `Confirm your email address for ${APP_NAME}`,
        lines: [
          `Confirm that this address is yours, on the page that opens. Then ${APP_NAME} can email you when you are away and customers wait for an answer${manages.memberships ? ', and when one of your WhatsApp numbers stops working' : ''}.`,
          'The link works for seven days.',
          `If you do not use ${APP_NAME}, ignore this email. Then we send nothing more.`,
        ],
        button: { label: 'Confirm your address', url: `${this.config.get('FRONTEND_URL', { infer: true })}/confirm-email?token=${token}` },
      });
    } catch (err) {
      const problem = err as MailError;
      this.logger.error(`Link for user ${userId} not sent: ${mailProblem(problem)}`);
      const isServer = certainlyNotSent(problem);
      if (before && (isServer || problem.responseCode)) {
        // The new link reached nobody, so the one they have goes on working.
        const { tokenHash, expiresAt, sentAt } = before;
        await this.prisma.emailLink.updateMany({ where: { userId, tokenHash: link.tokenHash }, data: { tokenHash, expiresAt, sentAt } });
      }
      if (isServer) await this.limits.refund(confirmMailLimits(userId));
      throw new ServiceUnavailableException('The email could not be sent. Try again in a few minutes.');
    }
    await this.prisma.emailLink.updateMany({ where: { userId, tokenHash: link.tokenHash }, data: { sentAt: new Date() } });
  }

  async preview(token: string): Promise<{ email: string; isConfirmed: boolean }> {
    const { email, emailConfirmedAt } = await this.userOf(token);
    return { email, isConfirmed: !!emailConfirmedAt };
  }

  /** Doing it again changes nothing. */
  async confirm(token: string): Promise<{ email: string }> {
    const { id, email } = await this.userOf(token);
    await this.prisma.user.updateMany({ where: { id, emailConfirmedAt: null }, data: { emailConfirmedAt: new Date() } });
    return { email };
  }

  private async userOf(token: string) {
    const link = await this.prisma.emailLink.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, email: true, emailConfirmedAt: true } } },
    });
    if (!link || link.expiresAt < new Date()) {
      throw new BadRequestException('This link is older than seven days, or a newer one replaced it.');
    }
    return link.user;
  }
}
