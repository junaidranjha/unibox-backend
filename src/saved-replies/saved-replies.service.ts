import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Role, type SavedReply } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { PrismaService } from 'src/prisma/prisma.service';
import type { SavedReplyDto, WriteSavedReplyDto } from './saved-reply.dto';

const MAX_REPLIES = 300;

/** Texts the whole team can reuse. Everyone may add; the author, owners and admins may change. */
@Injectable()
export class SavedRepliesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(user: AuthenticatedUser): Promise<SavedReplyDto[]> {
    const replies = await this.prisma.savedReply.findMany({
      where: { organizationId: user.organizationId },
      orderBy: { title: 'asc' },
    });
    return replies.map((r) => toDto(r, user));
  }

  async create(user: AuthenticatedUser, dto: WriteSavedReplyDto): Promise<SavedReplyDto> {
    const { organizationId, userId: createdById } = user;
    if ((await this.prisma.savedReply.count({ where: { organizationId } })) >= MAX_REPLIES) {
      throw new BadRequestException(`A workspace can have ${MAX_REPLIES} saved replies at most`);
    }
    const reply = await this.prisma.savedReply.create({
      data: { organizationId, createdById, ...clean(dto) },
    });
    return toDto(reply, user);
  }

  async update(user: AuthenticatedUser, id: string, dto: WriteSavedReplyDto): Promise<SavedReplyDto> {
    await this.assertMayChange(user, id);
    return toDto(await this.prisma.savedReply.update({ where: { id }, data: clean(dto) }), user);
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    await this.assertMayChange(user, id);
    await this.prisma.savedReply.deleteMany({ where: { id } });
  }

  private async assertMayChange(user: AuthenticatedUser, id: string): Promise<void> {
    const reply = await this.prisma.savedReply.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!reply) throw new NotFoundException();
    if (!mayChange(reply, user)) {
      throw new ForbiddenException('Only its author, an admin or the owner can change this reply');
    }
  }
}

const mayChange = (reply: SavedReply, user: AuthenticatedUser): boolean =>
  user.role !== Role.AGENT || reply.createdById === user.userId;

function clean(dto: WriteSavedReplyDto): { title: string; text: string } {
  const title = dto.title.trim();
  const text = dto.text.trim();
  if (!title || !text) throw new BadRequestException('Fill in both the name and the text');
  return { title, text };
}

function toDto(reply: SavedReply, user: AuthenticatedUser): SavedReplyDto {
  return { id: reply.id, title: reply.title, text: reply.text, canEdit: mayChange(reply, user) };
}
