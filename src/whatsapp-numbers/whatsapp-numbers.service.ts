import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { WhatsAppProvider, type Role, type WhatsAppNumber } from '@prisma/client';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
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
  isActive?: boolean; // UNOFFICIAL numbers start inactive until the session reaches ready
}

@Injectable()
export class WhatsAppNumbersService {
  constructor(private readonly prisma: PrismaService) {}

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
    if (exists) throw new ConflictException('phoneNumberId already connected');

    const { provider, externalId, ...rest } = dto;
    const number = await this.prisma.whatsAppNumber.create({
      data: {
        organizationId,
        provider: provider ?? WhatsAppProvider.META,
        externalId,
        ...rest,
      },
    });
    return this.toDto(number, []);
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdateWhatsAppNumberDto,
  ): Promise<WhatsAppNumberDto> {
    const number = await this.getOrThrow(organizationId, id);
    const updated = await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data: dto,
      include: { assignments: true },
    });
    return this.toDto(updated, updated.assignments.map((a) => a.userId));
  }

  async remove(organizationId: string, id: string): Promise<void> {
    await this.getOrThrow(organizationId, id);
    await this.prisma.whatsAppNumber.delete({ where: { id } });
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
      isActive: n.isActive,
      createdAt: n.createdAt,
      assignedUserIds,
    };
  }
}
