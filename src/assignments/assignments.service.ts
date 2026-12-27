import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role, type Conversation } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConversationsService } from 'src/conversations/conversations.service';
import { dropRemindersOfOthers } from 'src/conversations/reminder';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { ConversationDto } from 'src/conversations/dto/conversation.dto';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';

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
      if (!targetUserId) throw new ForbiddenException('Choose who gets this chat');
      if (targetUserId !== actor.userId) return this.handOver(actor, conv, targetUserId);
      await this.claim(actor, conv);
      return this.announce(actor, conv.id, null);
    }

    const userId =
      targetUserId ?? (await this.pickRoundRobin(actor.organizationId, conv.whatsappNumberId));
    if (!userId) throw new BadRequestException('No eligible assignee');

    await this.assertMember(actor.organizationId, userId);
    const before = await this.prisma.conversationAssignment.findUnique({
      where: { conversationId },
      select: { userId: true },
    });
    await this.prisma.conversationAssignment.upsert({
      where: { conversationId },
      create: {
        organizationId: actor.organizationId,
        conversationId,
        userId,
        assignedById: actor.userId,
        isNew: userId !== actor.userId,
      },
      update: {
        userId,
        assignedById: actor.userId,
        assignedAt: new Date(),
        isAutomatic: false,
        ...(before?.userId === userId ? {} : { isNew: userId !== actor.userId }),
      },
    });
    await dropRemindersOfOthers(this.prisma, conversationId, userId);
    return this.announce(actor, conv.id, before?.userId === userId ? null : userId);
  }

  /**
   * An agent gives a chat they can see to a teammate, on any number, as admins can. An owner or admin
   * must have allowed it. The agent usually loses sight of the chat, so there is no access check
   * afterwards. The writes are conditional: a chat that someone else just took stays theirs.
   */
  private async handOver(
    actor: AuthenticatedUser,
    conv: Conversation,
    userId: string,
  ): Promise<ConversationDto> {
    const membership = await this.prisma.membership.findUnique({
      where: { id: actor.membershipId },
      select: { canHandOver: true },
    });
    if (!membership?.canHandOver) {
      throw new ForbiddenException('You cannot hand over chats. Ask an owner or admin to allow it.');
    }
    await this.assertMember(actor.organizationId, userId);

    const given = { userId, assignedById: actor.userId, assignedAt: new Date(), isNew: true, isAutomatic: false };
    let { count } = await this.prisma.conversationAssignment.updateMany({
      where: { conversationId: conv.id, userId: actor.userId },
      data: given,
    });
    if (count === 0) {
      const canSee = await this.conversations.userCanAccess(actor, {
        organizationId: conv.organizationId,
        whatsappNumberId: conv.whatsappNumberId,
        assignment: null,
      });
      if (canSee) {
        // conversationId is unique, so this inserts nothing if the chat belongs to someone.
        ({ count } = await this.prisma.conversationAssignment.createMany({
          data: [{ ...given, organizationId: actor.organizationId, conversationId: conv.id }],
          skipDuplicates: true,
        }));
      }
    }
    if (count === 0) throw new ForbiddenException('This chat is no longer yours, so it was not handed over.');
    await dropRemindersOfOthers(this.prisma, conv.id, userId);
    return this.announce(actor, conv.id, userId);
  }

  /** Update everyone's screens, and tell the new holder who gave them the chat. */
  private async announce(
    actor: AuthenticatedUser,
    conversationId: string,
    newHolder: string | null,
  ): Promise<ConversationDto> {
    const before = await this.conversations.publish(conversationId);
    // Not returned: the one who gave it away may have no access to what it was joined with.
    const id = await this.conversations.joinIfWaiting(actor.organizationId, conversationId, true);
    const conversation = id === conversationId ? before : await this.conversations.publish(id);
    if (newHolder && newHolder !== actor.userId) {
      const giver = await this.prisma.user.findUnique({
        where: { id: actor.userId },
        select: { name: true },
      });
      this.realtime.emitConversationAssigned(actor.organizationId, newHolder, {
        conversation,
        assignedByName: giver?.name ?? 'A teammate',
      });
    }
    return before;
  }

  private async assertMember(organizationId: string, userId: string): Promise<void> {
    const member = await this.prisma.membership.findFirst({
      where: { organizationId, userId },
      select: { id: true },
    });
    if (!member) throw new BadRequestException('This person is no longer in your team');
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
    // No access check on purpose: an agent who releases a chat may lose sight of it, still a success.
    return this.announce(actor, conv.id, null);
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
      data: { assignedById: actor.userId, assignedAt: new Date(), isAutomatic: false },
    });
    if (reclaimed.count === 0) {
      throw new ForbiddenException('Conversation is already assigned to someone else');
    }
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
