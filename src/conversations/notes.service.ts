import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { PrismaService } from 'src/prisma/prisma.service';
import { LiveAlertsService } from 'src/alerts/live-alerts.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { findConversationViewers } from './conversation-viewers';
import { ConversationsService } from './conversations.service';
import type { CreateNoteDto, MentionableDto, NoteDto } from './dto/conversation.dto';

const NOTE_INCLUDE = {
  author: { select: { name: true } },
  mentions: { select: { userId: true } },
} satisfies Prisma.ConversationNoteInclude;

const MAX_NOTES = 500;

/**
 * Notes the team writes to each other about a chat. They have their own table and this service has
 * no access to WhatsApp sending, so a note cannot reach the customer.
 */
@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly realtime: RealtimeGateway,
    private readonly alerts: LiveAlertsService,
  ) {}

  /** The newest notes of a chat, oldest first. */
  async list(user: AuthenticatedUser, conversationId: string): Promise<NoteDto[]> {
    await this.conversations.loadAccessible(user, conversationId);
    const notes = await this.prisma.conversationNote.findMany({
      where: { conversationId, organizationId: user.organizationId },
      include: NOTE_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: MAX_NOTES,
    });
    return notes.reverse().map(toDto);
  }

  async create(
    user: AuthenticatedUser,
    chatId: string,
    dto: CreateNoteDto,
  ): Promise<NoteDto> {
    const text = dto.text.trim();
    if (!text) throw new BadRequestException('Write something first');
    const { id: conversationId } = await this.conversations.loadCurrent(user, chatId);

    // Mentioning someone does not give them access, so keep only those who can open the chat.
    const viewers = new Set((await this.mentionableIn(user, conversationId)).map((v) => v.userId));
    const mentioned = [...new Set(dto.mentionedUserIds ?? [])].filter((id) => viewers.has(id));

    const note = await this.prisma.conversationNote.create({
      data: {
        organizationId: user.organizationId,
        conversationId,
        authorId: user.userId,
        text,
        mentions: { create: mentioned.map((userId) => ({ userId })) },
      },
      include: NOTE_INCLUDE,
    });
    const created = toDto(note);
    this.realtime.emitNoteCreated(user.organizationId, created);
    await this.conversations.publish(conversationId);
    await this.alerts.mentioned(user.organizationId, created);
    return created;
  }

  async mentionable(user: AuthenticatedUser, conversationId: string): Promise<MentionableDto[]> {
    await this.conversations.loadAccessible(user, conversationId);
    return this.mentionableIn(user, conversationId);
  }

  private async mentionableIn(
    user: AuthenticatedUser,
    conversationId: string,
  ): Promise<MentionableDto[]> {
    const { allowed } = await findConversationViewers(
      this.prisma,
      user.organizationId,
      conversationId,
    );
    return allowed.filter((v) => v.userId !== user.userId);
  }
}

function toDto(
  note: Prisma.ConversationNoteGetPayload<{ include: typeof NOTE_INCLUDE }>,
): NoteDto {
  return {
    id: note.id,
    conversationId: note.conversationId,
    text: note.text,
    authorId: note.authorId,
    authorName: note.author.name,
    mentionedUserIds: note.mentions.map((m) => m.userId),
    createdAt: note.createdAt,
  };
}
