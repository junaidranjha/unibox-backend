import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { NumberColor, Prisma, WhatsAppProvider, type Role, type WhatsAppNumber } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { FileCleanupService } from 'src/media/file-cleanup.service';
import { DELETE_TX, retryDeadlock } from 'src/prisma/delete-transaction';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type {
  AssignUsersDto,
  CreateWhatsAppNumberDto,
  UpdateWhatsAppNumberDto,
  WhatsAppNumberDto,
} from './dto/whatsapp-number.dto';
import { APP_NAME } from 'src/common/brand';

export interface CreateNumberInput extends Omit<CreateWhatsAppNumberDto, 'wabaId'> {
  provider?: WhatsAppProvider;
  externalId?: string;
  wabaId?: string | null; // optional: UNOFFICIAL numbers have no WABA
  engine?: string | null; // UNOFFICIAL gateway engine hint (BAILEYS | WWEBJS)
  isConnected?: boolean; // UNOFFICIAL numbers are not connected until the session reaches ready
}

@Injectable()
export class WhatsAppNumbersService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WhatsAppNumbersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly credentials: CredentialsService,
    private readonly files: FileCleanupService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  /** Encrypt tokens saved before there was a key, or with an older key. */
  async onApplicationBootstrap(): Promise<void> {
    const current = this.credentials.currentPrefix;
    if (!current) return;
    const outdated = await this.prisma.whatsAppNumber.findMany({
      where: { NOT: { accessToken: { startsWith: current } } },
      select: { id: true, accessToken: true },
    });
    let done = 0;
    for (const { id, accessToken } of outdated) {
      try {
        // Only if unchanged, so a token replaced meanwhile is not overwritten with the old one.
        const { count } = await this.prisma.whatsAppNumber.updateMany({
          where: { id, accessToken },
          data: { accessToken: this.credentials.encrypt(this.credentials.decrypt(accessToken)) },
        });
        done += count;
      } catch (err) {
        this.logger.error(`Token of number ${id} not encrypted: ${(err as Error).message}`);
      }
    }
    if (done) this.logger.log(`Encrypted the saved tokens of ${done} number(s)`);
  }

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

  /**
   * Connect a Meta number from details an admin typed in. IDs are not secret, so Meta must first
   * confirm that the token may use the number.
   */
  async connectMeta(organizationId: string, dto: CreateWhatsAppNumberDto): Promise<WhatsAppNumberDto> {
    const phone = await this.whatsapp.findMetaPhone(dto.wabaId, dto.phoneNumberId, dto.accessToken);
    return this.create(organizationId, { ...dto, displayPhone: phone?.displayPhone ?? dto.displayPhone });
  }

  async assertNotConnected(phoneNumberId: string): Promise<void> {
    const exists = await this.prisma.whatsAppNumber.findUnique({ where: { phoneNumberId } });
    if (exists) throw alreadyConnected();
  }

  /** Saves a number. The caller must first prove that this workspace may use it. */
  async create(organizationId: string, dto: CreateNumberInput): Promise<WhatsAppNumberDto> {
    await this.assertNotConnected(dto.phoneNumberId);

    const { provider, externalId, accessToken, ...rest } = dto;
    const number = await this.prisma.whatsAppNumber
      .create({
        data: {
          organizationId,
          provider: provider ?? WhatsAppProvider.META,
          externalId,
          accessToken: this.credentials.encrypt(accessToken),
          color: await this.leastUsedColor(organizationId),
          ...rest,
        },
      })
      .catch((err: unknown) => {
        // Two people connected it at the same moment.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw alreadyConnected();
        throw err;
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
      data: {
        ...data,
        ...(data.accessToken !== undefined
          ? { accessToken: this.credentials.encrypt(data.accessToken) }
          : {}),
      },
      include: { assignments: true },
    });
    this.realtime.emitNumberUpdated(organizationId, id);
    return this.toDto(updated, updated.assignments.map((a) => a.userId));
  }

  /** Deletes the number with its chats, their files, and the contacts that had no other chat. */
  async remove(organizationId: string, id: string): Promise<void> {
    await this.getOrThrow(organizationId, id);
    const viewers = await this.realtime.numberViewers(organizationId, id);
    await retryDeadlock(() =>
      this.prisma.$transaction(async (tx) => {
        // New chats need this row, so none can start between listing the chats and deleting them.
        await tx.$queryRaw`SELECT 1 FROM "WhatsAppNumber" WHERE "id" = ${id} FOR UPDATE`;
        await this.files.markChats(tx, Prisma.sql`"whatsappNumberId" = ${id}`);
        await tx.whatsAppNumber.delete({ where: { id, organizationId } });
        await deleteContactsWithoutChats(tx, organizationId);
      }, DELETE_TX),
    );
    await this.files.start();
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

  /** An org-owned number, or an error. Its accessToken is encrypted: see CredentialsService. */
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

const alreadyConnected = (): ConflictException =>
  new ConflictException(`This number is already connected to ${APP_NAME}`);

async function deleteContactsWithoutChats(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  const withoutChats = Prisma.sql`c."organizationId" = ${organizationId}
    AND NOT EXISTS (SELECT 1 FROM "Conversation" v WHERE v."contactId" = c."id")`;
  // Lock first and look again after: a chat that starts right now would be deleted with its contact.
  const found = await tx.$queryRaw<{ id: string }[]>`SELECT c."id" FROM "Contact" c WHERE ${withoutChats} FOR UPDATE`;
  const ids = found.map((c) => c.id);
  await tx.$executeRaw`DELETE FROM "Contact" c WHERE c."id" = ANY(${ids}) AND ${withoutChats}`;
}
