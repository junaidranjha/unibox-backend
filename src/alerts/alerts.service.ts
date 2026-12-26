import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { QuietHours } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import type { AlertsDto, NumberAlertDto } from './dto/alerts.dto';
import { ALERT_DEFAULTS, quietDaysOf } from './quiet-hours';

/** How each person wants to be told, for themselves only. */
@Injectable()
export class AlertsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(user: AuthenticatedUser): Promise<AlertsDto> {
    const [{ emailAfter, numberAlerts }, numbers] = await Promise.all([
      this.prisma.membership.findUniqueOrThrow({
        where: { id: user.membershipId },
        select: { emailAfter: true, numberAlerts: true },
      }),
      this.prisma.whatsAppNumber.findMany({ where: visibleNumbersWhere(user), select: { id: true }, orderBy: { createdAt: 'asc' } }),
    ]);
    return {
      emailAfter,
      numbers: numbers.map(({ id }) => {
        const alert = numberAlerts.find((a) => a.whatsappNumberId === id) ?? ALERT_DEFAULTS;
        // A later version may have stored a choice that this one does not offer, and does not follow.
        const quiet = alert.quiet === QuietHours.DAYS ? QuietHours.DAYS : QuietHours.NEVER;
        return { whatsappNumberId: id, email: alert.email, quiet, quietDays: quietDaysOf(alert) };
      }),
    };
  }

  async update({ membershipId }: AuthenticatedUser, emailAfter: number): Promise<void> {
    await this.prisma.membership.updateMany({ where: { id: membershipId }, data: { emailAfter } });
  }

  /** All of them or none. */
  async saveNumbers(user: AuthenticatedUser, numbers: NumberAlertDto[]): Promise<void> {
    const { membershipId } = user;
    if (numbers.some((n) => n.quietDays.some((d) => !d.all && d.from === d.to))) {
      throw new BadRequestException('Quiet hours cannot start and end at the same time');
    }
    const ids = numbers.map((n) => n.whatsappNumberId);
    const seen = await this.prisma.whatsAppNumber.count({ where: { AND: [visibleNumbersWhere(user), { id: { in: ids } }] } });
    if (seen !== ids.length) throw new NotFoundException('Number not found');
    await this.prisma.$transaction(
      numbers.map(({ whatsappNumberId, email, quiet, quietDays }) => {
        const days = quietDays.map(({ day, all, until, from, to }) => ({ day, all, until, from, to }));
        const data = { email, quiet, quietDays: days };
        return this.prisma.numberAlert.upsert({
          where: { membershipId_whatsappNumberId: { membershipId, whatsappNumberId } },
          create: { membershipId, whatsappNumberId, ...data },
          update: data,
        });
      }),
    );
  }
}
