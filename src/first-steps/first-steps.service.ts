import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApprovedStatus, FirstSteps, InviteStatus, MessageDirection, MessageStatus, Role } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import type { ApprovedStep, FirstStepsDto, MyFirstStepsDto } from './dto/first-steps.dto';

/** The first that one of the messages has. A refused one counts only when no other is on its way. */
const APPROVED: Array<[ApprovedStep, ApprovedStatus[]]> = [
  ['READY', [ApprovedStatus.APPROVED, ApprovedStatus.PAUSED]],
  ['SENT', [ApprovedStatus.SENDING, ApprovedStatus.WAITING]],
  ['REFUSED', [ApprovedStatus.REFUSED]],
];

/** Minutes, until somebody chooses. The default in the schema. */
const EMAIL_AFTER = 15;

/** What a new person sees first in the inbox. Nothing is ticked by hand: every tick comes from what happened. */
@Injectable()
export class FirstStepsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async get(user: AuthenticatedUser): Promise<MyFirstStepsDto> {
    const { firstSteps: state } = await this.prisma.membership.findUniqueOrThrow({
      where: { id: user.membershipId },
      select: { firstSteps: true },
    });
    const isShown = state === FirstSteps.OPEN || state === FirstSteps.HIDDEN;
    return { state, steps: isShown ? await this.steps(user) : null };
  }

  private async steps({ organizationId, userId, role, membershipId }: AuthenticatedUser): Promise<FirstStepsDto> {
    const isManager = role !== Role.AGENT;
    const [reply, chosen, others, invited, org, approved] = await Promise.all([
      this.prisma.message.findFirst({
        where: {
          organizationId,
          sentByUserId: userId,
          direction: MessageDirection.OUTBOUND,
          status: { in: [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ] },
        },
        select: { id: true },
      }),
      this.prisma.membership.count({
        where: { id: membershipId, OR: [{ numberAlerts: { some: {} } }, { popupText: false }, { emailAfter: { not: EMAIL_AFTER } }] },
      }),
      this.prisma.membership.findMany({
        where: { organizationId, userId: { not: userId } },
        select: { user: { select: { name: true } } },
      }),
      isManager
        ? this.prisma.invite.count({ where: { organizationId, status: InviteStatus.PENDING, expiresAt: { gt: new Date() } } })
        : 0,
      this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { worksAlone: true } }),
      isManager && this.config.get('APPROVED_MESSAGES_ENABLED', { infer: true }) ? this.approved(organizationId) : null,
    ]);
    return {
      hasReplied: !!reply,
      hasChosenAlerts: chosen > 0,
      others: others.length,
      otherName: others.length === 1 ? others[0].user.name : null,
      invited,
      worksAlone: org.worksAlone,
      approved,
    };
  }

  private async approved(organizationId: string): Promise<ApprovedStep> {
    const found = await this.prisma.approvedMessage.groupBy({ by: ['status'], where: { organizationId } });
    return APPROVED.find(([, statuses]) => found.some((f) => statuses.includes(f.status)))?.[0] ?? 'NONE';
  }

  /** Somebody who never had them does not get them. */
  async update(user: AuthenticatedUser, state: FirstSteps): Promise<void> {
    await this.prisma.membership.updateMany({
      where: { id: user.membershipId, firstSteps: { not: null } },
      data: { firstSteps: state },
    });
  }

  async setWorksAlone(organizationId: string, worksAlone: boolean): Promise<void> {
    await this.prisma.organization.update({ where: { id: organizationId }, data: { worksAlone } });
  }
}
