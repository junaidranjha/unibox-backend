import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import type { ConversationDto, LabelDto } from 'src/conversations/dto/conversation.dto';
import { PrismaService } from 'src/prisma/prisma.service';

const MAX_LABELS = 200;

/** Labels belong to the organization and can be put on any chat the user can see. */
@Injectable()
export class LabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
  ) {}

  list(user: AuthenticatedUser): Promise<LabelDto[]> {
    return this.prisma.label.findMany({
      where: { organizationId: user.organizationId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /** Create a label, or return the one that already has this name in any letter case. */
  async create(user: AuthenticatedUser, rawName: string): Promise<LabelDto> {
    const name = rawName.trim().replace(/\s+/g, ' ');
    if (!name) throw new BadRequestException('Give the label a name');
    const { organizationId } = user;
    // Compared here: a case-insensitive database match would read "%" and "_" as wildcards.
    const labels = await this.list(user);
    const existing = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    if (labels.length >= MAX_LABELS) {
      throw new BadRequestException(`A workspace can have ${MAX_LABELS} labels at most`);
    }
    const { id } = await this.prisma.label.upsert({
      where: { organizationId_name: { organizationId, name } },
      create: { organizationId, name },
      update: {},
    });
    return { id, name };
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const { count } = await this.prisma.label.deleteMany({
      where: { id, organizationId: user.organizationId },
    });
    if (count === 0) throw new NotFoundException();
  }

  async attach(
    user: AuthenticatedUser,
    conversationId: string,
    labelId: string,
  ): Promise<ConversationDto> {
    await this.conversations.loadAccessible(user, conversationId);
    const label = await this.prisma.label.findFirst({
      where: { id: labelId, organizationId: user.organizationId },
      select: { id: true },
    });
    if (!label) throw new NotFoundException('Label not found');
    await this.prisma.conversationLabel.createMany({
      data: [{ conversationId, labelId }],
      skipDuplicates: true,
    });
    return this.conversations.publish(conversationId);
  }

  async detach(
    user: AuthenticatedUser,
    conversationId: string,
    labelId: string,
  ): Promise<ConversationDto> {
    await this.conversations.loadAccessible(user, conversationId);
    await this.prisma.conversationLabel.deleteMany({ where: { conversationId, labelId } });
    return this.conversations.publish(conversationId);
  }
}
