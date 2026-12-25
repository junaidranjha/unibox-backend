import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role, type Conversation } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { ConversationDto } from 'src/conversations/dto/conversation.dto';

@Injectable()
export class AssignmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async assign(
    actor: AuthenticatedUser,
    conversationId: string,
    targetUserId: string | undefined,
  ): Promise<ConversationDto> {
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv || conv.organizationId !== actor.organizationId) throw new NotFoundException();

    if (actor.role === Role.AGENT) {
      if (!targetUserId || targetUserId !== actor.userId) {
        throw new ForbiddenException('Agents can only claim conversations for themselves');
      }
      await this.claim(actor, conv);
      return this.publish(actor, conv);
    }

    const userId =
      targetUserId ?? (await this.pickRoundRobin(actor.organizationId, conv.whatsappNumberId));
    if (!userId) throw new BadRequestException('No eligible assignee');

    const member = await this.prisma.membership.findFirst({
      where: { organizationId: actor.organizationId, userId },
    });
    if (!member) throw new BadRequestException('User not in organization');

    await this.prisma.conversationAssignment.upsert({
      where: { conversationId },
      create: {
        organizationId: actor.organizationId,
        conversationId,
        userId,
        assignedById: actor.userId,
      },
      update: { userId, assignedById: actor.userId, assignedAt: new Date() },
    });
    return this.publish(actor, conv);
  }

  async unassign(actor: AuthenticatedUser, conversationId: string): Promise<ConversationDto> {
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv || conv.organizationId !== actor.organizationId) throw new NotFoundException();
    if (actor.role === Role.AGENT) {
      const { count } = await this.prisma.conversationAssignment.deleteMany({
        where: { conversationId, userId: actor.userId },
      });
      if (count === 0) throw new ForbiddenException('Can only unassign your own conversations');
    } else {
      await this.prisma.conversationAssignment.deleteMany({ where: { conversationId } });
    }
    return this.publish(actor, conv);
  }

  /**
   * Agents may take an unassigned conversation on one of their numbers, or re-claim their own.
   * The writes are conditional, so two agents claiming at once cannot both win.
   */
  private async claim(actor: AuthenticatedUser, conv: Conversation): Promise<void> {
    const current = await this.prisma.conversationAssignment.findUnique({
      where: { conversationId: conv.id },
      select: { userId: true },
    });
    if (current && current.userId !== actor.userId) {
      throw new ForbiddenException('Conversation is already assigned to someone else');
    }

    if (!current) {
      const canSee = await this.conversations.userCanAccess(actor, {
        organizationId: conv.organizationId,
        whatsappNumberId: conv.whatsappNumberId,
        assignment: null,
      });
      if (!canSee) throw new ForbiddenException('Not assigned to this number');

      // conversationId is unique, so this inserts nothing if someone else got there first.
      const created = await this.prisma.conversationAssignment.createMany({
        data: [
          {
            organizationId: actor.organizationId,
            conversationId: conv.id,
            userId: actor.userId,
            assignedById: actor.userId,
          },
        ],
        skipDuplicates: true,
      });
      if (created.count === 1) return;
    }

    const reclaimed = await this.prisma.conversationAssignment.updateMany({
      where: { conversationId: conv.id, userId: actor.userId },
      data: { assignedById: actor.userId, assignedAt: new Date() },
    });
    if (reclaimed.count === 0) {
      throw new ForbiddenException('Conversation is already assigned to someone else');
    }
  }

  /**
   * Broadcast and return the conversation after a committed change. Deliberately skips the
   * actor's access check: an agent can lose access by unassigning, which is still a success.
   */
  private async publish(actor: AuthenticatedUser, conv: Conversation): Promise<ConversationDto> {
    const updated = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      include: { contact: true, assignment: { include: { user: true } } },
    });
    const dto = this.conversations.toDto(updated, updated.contact, updated.assignment);
    this.realtime.emitConversationUpdated(actor.organizationId, conv.whatsappNumberId, dto);
    return dto;
  }

  /**
   * Simple round-robin: pick the user assigned to this number with the fewest
   * open conversations. Falls back to admins/owners when no one is assigned.
   */
  async pickRoundRobin(organizationId: string, whatsappNumberId: string): Promise<string | null> {
    const numberAssignees = await this.prisma.numberAssignment.findMany({
      where: {
        organizationId,
        whatsappNumberId,
        // Skip leftover rows of people who are no longer members.
        user: { memberships: { some: { organizationId } } },
      },
      select: { userId: true },
    });
    let candidateIds = numberAssignees.map((n) => n.userId);
    if (candidateIds.length === 0) {
      const admins = await this.prisma.membership.findMany({
        where: {
          organizationId,
          role: { in: [Role.OWNER, Role.ADMIN] },
        },
        select: { userId: true },
      });
      candidateIds = admins.map((a) => a.userId);
    }
    if (candidateIds.length === 0) return null;

    const counts = await this.prisma.conversationAssignment.groupBy({
      by: ['userId'],
      where: { organizationId, userId: { in: candidateIds } },
      _count: { userId: true },
    });
    const byUser = new Map(counts.map((c) => [c.userId, c._count.userId]));
    candidateIds.sort((a, b) => (byUser.get(a) ?? 0) - (byUser.get(b) ?? 0));
    return candidateIds[0];
  }
}
