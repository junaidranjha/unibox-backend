import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import type { Queue } from 'bullmq';
import { randomBytes } from 'node:crypto';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { Env } from 'src/config/env.schema';
import { MailService } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { addSoon } from 'src/queues/add-soon';
import { QUEUE_NAMES, type MailJobData } from 'src/queues/queue.constants';
import { KNOWN_PLACE_MS, passwordLimits, placeOf, resetMailLimits } from './auth-limits';
import { hashToken } from './auth.service';
import type { ResetPasswordDto, ResetPreviewDto } from './dto/auth.dto';
import { APP_NAME } from 'src/common/brand';

const LINK_LIFETIME_MS = 60 * 60_000;

/** "Forgot password": a mailed link that works once, for an hour. A newer link replaces it. */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: RateLimitService,
    private readonly sessionEvents: SessionEventsService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_NAMES.MAIL) private readonly queue: Queue<MailJobData>,
  ) {}

  /**
   * Always does the same and takes the same time. Whether the email has an account is looked up
   * later, in the queue, so nobody can find out by asking here.
   */
  async request(rawEmail: string, ip: string): Promise<void> {
    if (!this.mail.enabled) {
      throw new ServiceUnavailableException('Password reset by email is not available');
    }
    const email = rawEmail.toLowerCase();
    await this.limits.hit(resetMailLimits(email, ip));
    try {
      await addSoon<MailJobData>(this.queue, 'mail', { kind: 'password-reset', email });
    } catch (err) {
      this.logger.error(`Password mail not queued: ${(err as Error).message}`);
      throw new ServiceUnavailableException('The email could not be sent. Try again in a few minutes.');
    }
  }

  /** Runs in the queue. */
  async sendLink(email: string): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    const { count } = await this.prisma.user.updateMany({
      where: { email },
      data: {
        resetTokenHash: hashToken(token),
        resetExpiresAt: new Date(Date.now() + LINK_LIFETIME_MS),
      },
    });
    if (!count) return;
    await this.mail.send({
      to: email,
      subject: `Choose a new ${APP_NAME} password`,
      lines: [
        `Someone asked for a new password for your ${APP_NAME} account. If it was you, choose one here:`,
        'The link works once, for one hour.',
        'If it was not you, ignore this email. Your password stays the same.',
      ],
      button: {
        label: 'Choose a new password',
        url: `${this.frontendUrl}/reset-password?token=${token}`,
      },
    });
  }

  /** Runs in the queue. Tells the owner of the account, in case it was somebody else. */
  async sendChanged(email: string): Promise<void> {
    await this.mail.send({
      to: email,
      subject: `Your ${APP_NAME} password was changed`,
      lines: [
        `The password of your ${APP_NAME} account was just changed, and every device was signed out. If it was you, there is nothing to do. If it was not you, take your account back at once:`,
        'If it was not you, change the password of this mailbox too. Somebody may be reading it.',
      ],
      button: { label: 'Choose a new password', url: `${this.frontendUrl}/forgot-password` },
    });
  }

  private get frontendUrl(): string {
    return this.config.get('FRONTEND_URL', { infer: true });
  }

  async preview(token: string): Promise<ResetPreviewDto> {
    return { email: (await this.findUser(token)).email };
  }

  async reset({ token, password }: ResetPasswordDto, ip: string): Promise<void> {
    const user = await this.findUser(token);
    const passwordHash = await argon2.hash(password);
    // The token is checked again here, so of two requests at once only one can use it.
    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, resetTokenHash: hashToken(token), resetExpiresAt: { gt: new Date() } },
      data: {
        passwordHash,
        passwordChangedAt: new Date(),
        // The link came in an email, so the address is theirs.
        emailConfirmedAt: user.emailConfirmedAt ?? new Date(),
        resetTokenHash: null,
        resetExpiresAt: null,
        refreshTokenHash: null,
      },
    });
    if (count !== 1) throw deadLink();
    this.sessionEvents.revoke({ userId: user.id });

    // Whoever reads the mailbox is not a stranger. Wrong tries from before must not keep them out.
    await this.limits.clear(passwordLimits(user.email, ip, true).filter((l) => l.name === 'password'));
    await this.limits.remember(placeOf(user.email, ip), KNOWN_PLACE_MS);
    try {
      await addSoon<MailJobData>(this.queue, 'mail', { kind: 'password-changed', email: user.email });
    } catch (err) {
      // The password is changed, so do not answer with an error.
      this.logger.error(`"Password changed" mail not queued: ${(err as Error).message}`);
    }
  }

  private async findUser(token: string): Promise<{ id: string; email: string; emailConfirmedAt: Date | null }> {
    const user = await this.prisma.user.findFirst({
      where: { resetTokenHash: hashToken(token), resetExpiresAt: { gt: new Date() } },
      select: { id: true, email: true, emailConfirmedAt: true },
    });
    if (!user) throw deadLink();
    return user;
  }
}

const deadLink = (): BadRequestException =>
  new BadRequestException('This link was already used, replaced or is older than an hour. Ask for a new one.');
