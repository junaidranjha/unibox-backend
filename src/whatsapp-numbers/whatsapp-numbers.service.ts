import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { NumberColor, WhatsAppProvider, type Role, type WhatsAppNumber } from '@prisma/client';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type {
  AssignUsersDto,
  CreateWhatsAppNumberDto,
  UpdateWhatsAppNumberDto,
  WhatsAppNumberDto,
} from './dto/whatsapp-number.dto';

export interface CreateNumberInput extends Omit<CreateWhatsAppNumberDto, 'wabaId'> {
  provider?: WhatsAppProvider;
  externalId?: string;
  wabaId?: string | null; // optional: UNOFFICIAL numbers have no WABA
  engine?: string | null; // UNOFFICIAL gateway engine hint (BAILEYS | WWEBJS)
  isConnected?: boolean; // UNOFFICIAL numbers are not connected until the session reaches ready
}

@Injectable()
export class WhatsAppNumbersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** The numbers this user may see; agents do not get the whole organization's list. */
  async list(viewer: {
    userId: string;
    role: Role;
    organizationId: string;
  }): Promise<WhatsAppNumberDto[]> {
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: visibleNumbersWhere(viewer),
      include: { assignments: true },
      orderBy: { createdAt: 'asc' },
    });
    return numbers.map((n) =>
      this.toDto(n, n.assignments.map((a) => a.userId)),
    );
  }

  async create(organizationId: string, dto: CreateNumberInput): Promise<WhatsAppNumberDto> {
    const exists = await this.prisma.whatsAppNumber.findUnique({
      where: { phoneNumberId: dto.phoneNumberId },
    });
    if (exists) throw new ConflictException('This number is already connected to Unibox');

    const { provider, externalId, ...rest } = dto;
    const number = await this.prisma.whatsAppNumber.create({
      data: {
        organizationId,
        provider: provider ?? WhatsAppProvider.META,
        externalId,
        color: await this.leastUsedColor(organizationId),
        ...rest,
      },
    });
    this.realtime.emitNumberUpdated(organizationId, number.id);
    return this.toDto(number, []);
  }

  /** One phone twice would split its chats over two numbers. */
  async assertPhoneIsNew(organizationId: string, displayPhone: string): Promise<void> {
    const digits = displayPhone.replace(/\D/g, '');
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: { organizationId },
      select: { displayName: true, displayPhone: true },
    });
    const same = numbers.find((n) => n.displayPhone.replace(/\D/g, '') === digits);
    if (same) {
      throw new ConflictException(
        `This phone is already in your numbers as "${same.displayName}". Use Reconnect there.`,
      );
    }
  }

  private async leastUsedColor(organizationId: string): Promise<NumberColor> {
    const used = await this.prisma.whatsAppNumber.groupBy({
      by: ['color'],
      where: { organizationId },
      _count: { _all: true },
    });
    const count = new Map(used.map((u) => [u.color, u._count._all]));
    return Object.values(NumberColor).reduce((best, color) =>
      (count.get(color) ?? 0) < (count.get(best) ?? 0) ? color : best,
    );
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdateWhatsAppNumberDto,
  ): Promise<WhatsAppNumberDto> {
    return this.write(organizationId, id, dto);
  }

  /** Record whether the number is linked to WhatsApp. Separate from an admin switching it off. */
  setConnected(organizationId: string, id: string, isConnected: boolean): Promise<WhatsAppNumberDto> {
    return this.write(organizationId, id, { isConnected });
  }

  /** Point a QR number at a new gateway session. Its chats stay, because the number stays. */
  replaceSession(
    organizationId: string,
    id: string,
    session: { sessionId: string; accessToken: string },
  ): Promise<WhatsAppNumberDto> {
    return this.write(organizationId, id, {
      phoneNumberId: session.sessionId,
      externalId: session.sessionId,
      accessToken: session.accessToken,
      isConnected: false,
    });
  }

  /** Forget a session that was linked to the wrong phone, so none of its events match this number. */
  async dropSession(organizationId: string, id: string, sessionId: string): Promise<void> {
    const number = await this.getOrThrow(organizationId, id);
    if (number.phoneNumberId !== sessionId) return; // someone already started a new one
    await this.write(organizationId, id, {
      phoneNumberId: `dropped-${sessionId}`,
      externalId: null,
      isConnected: false,
    });
  }

  private async write(
    organizationId: string,
    id: string,
    data: UpdateWhatsAppNumberDto &
      Partial<Pick<WhatsAppNumber, 'phoneNumberId' | 'externalId' | 'isConnected'>>,
  ): Promise<WhatsAppNumberDto> {
    const number = await this.getOrThrow(organizationId, id);
    const updated = await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data,
      include: { assignments: true },
    });
    this.realtime.emitNumberUpdated(organizationId, id);
    return this.toDto(updated, updated.assignments.map((a) => a.userId));
  }

  async remove(organizationId: string, id: string): Promise<void> {
    await this.getOrThrow(organizationId, id);
    const viewers = await this.realtime.numberViewers(organizationId, id);
    await this.prisma.whatsAppNumber.delete({ where: { id } });
    this.realtime.emitNumberUpdated(organizationId, id, viewers);
  }

  async assignUsers(
    organizationId: string,
    id: string,
    dto: AssignUsersDto,
  ): Promise<WhatsAppNumberDto> {
    await this.getOrThrow(organizationId, id);

    const memberships = await this.prisma.membership.findMany({
      where: { organizationId, userId: { in: dto.userIds } },
    });
    const validIds = new Set(memberships.map((m) => m.userId));
    const toAssign = dto.userIds.filter((u) => validIds.has(u));
    const before = await this.realtime.numberViewers(organizationId, id);

    await this.prisma.$transaction([
      this.prisma.numberAssignment.deleteMany({ where: { whatsappNumberId: id } }),
      ...(toAssign.length
        ? [
            this.prisma.numberAssignment.createMany({
              data: toAssign.map((userId) => ({
                organizationId,
                whatsappNumberId: id,
                userId,
              })),
              skipDuplicates: true,
            }),
          ]
        : []),
    ]);

    const number = await this.prisma.whatsAppNumber.findUniqueOrThrow({
      where: { id },
      include: { assignments: true },
    });
    this.realtime.emitNumberUpdated(organizationId, id, before); // also to people who lost it
    return this.toDto(number, number.assignments.map((a) => a.userId));
  }

  async userCanAccessNumber(organizationId: string, userId: string, numberId: string): Promise<boolean> {
    const assignment = await this.prisma.numberAssignment.findFirst({
      where: { organizationId, whatsappNumberId: numberId, userId },
      select: { id: true },
    });
    return !!assignment;
  }

  /** Public accessor: fetch an org-owned number or throw. Used by the unofficial onboarding service. */
  getEntity(organizationId: string, id: string): Promise<WhatsAppNumber> {
    return this.getOrThrow(organizationId, id);
  }

  private async getOrThrow(organizationId: string, id: string): Promise<WhatsAppNumber> {
    const number = await this.prisma.whatsAppNumber.findUnique({ where: { id } });
    if (!number || number.organizationId !== organizationId) {
      throw new NotFoundException('WhatsApp number not found');
    }
    return number;
  }

  private toDto(n: WhatsAppNumber, assignedUserIds: string[]): WhatsAppNumberDto {
    return {
      id: n.id,
      provider: n.provider,
      phoneNumberId: n.phoneNumberId,
      wabaId: n.wabaId,
      displayPhone: n.displayPhone,
      displayName: n.displayName,
      color: n.color,
      isActive: n.isActive,
      isConnected: n.isConnected,
      createdAt: n.createdAt,
      assignedUserIds,
    };
  }
}
