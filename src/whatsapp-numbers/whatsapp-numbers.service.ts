import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { WhatsAppProvider, WhatsAppSessionStatus, type WhatsAppNumber } from '@prisma/client';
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
  isActive?: boolean; // legacy — mirror of sessionStatus=READY; kept for one release
  sessionStatus?: WhatsAppSessionStatus; // create-time override; onboarding paths set LINKING
}

@Injectable()
export class WhatsAppNumbersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(organizationId: string): Promise<WhatsAppNumberDto[]> {
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: { organizationId },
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

    const { provider, externalId, sessionStatus, ...rest } = dto;
    // UNOFFICIAL numbers start LINKING; Meta/360dialog numbers (which are stateless HTTP creds)
    // are considered READY as soon as they are created.
    const effectiveProvider = provider ?? WhatsAppProvider.META;
    const effectiveStatus =
      sessionStatus ??
      (effectiveProvider === WhatsAppProvider.UNOFFICIAL
        ? WhatsAppSessionStatus.LINKING
        : WhatsAppSessionStatus.READY);
    const number = await this.prisma.whatsAppNumber.create({
      data: {
        organizationId,
        provider: effectiveProvider,
        externalId,
        sessionStatus: effectiveStatus,
        isActive: effectiveStatus === WhatsAppSessionStatus.READY,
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
    // Legacy: a caller setting isActive updates sessionStatus accordingly so the two stay in sync
    // until the FE migrates fully to sessionStatus.
    const data: Record<string, unknown> = { ...dto };
    if (typeof dto.isActive === 'boolean') {
      data.sessionStatus = dto.isActive
        ? WhatsAppSessionStatus.READY
        : WhatsAppSessionStatus.DISCONNECTED;
      data.sessionStatusUpdatedAt = new Date();
    }
    const updated = await this.prisma.whatsAppNumber.update({
      where: { id: number.id },
      data,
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
    // sessionStatus is the source of truth; isActive is derived for back-compat.
    const isActive = n.sessionStatus === WhatsAppSessionStatus.READY;
    return {
      id: n.id,
      provider: n.provider,
      phoneNumberId: n.phoneNumberId,
      wabaId: n.wabaId,
      displayPhone: n.displayPhone,
      displayName: n.displayName,
      isActive,
      sessionStatus: n.sessionStatus,
      sessionStatusDetail: n.sessionStatusDetail,
      historyBackfillStatus: n.historyBackfillStatus,
      createdAt: n.createdAt,
      assignedUserIds,
    };
  }
}
