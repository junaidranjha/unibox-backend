import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import {
  ImportState,
  MetaLink,
  NumberColor,
  Prisma,
  WhatsAppProvider,
  type Role,
  type UnlinkReason,
  type WhatsAppNumber,
} from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { emptyHold, HOLD_MS } from 'src/conversations/held-names';
import { FileCleanupService } from 'src/media/file-cleanup.service';
import { DELETE_TX, retryDeadlock } from 'src/prisma/delete-transaction';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { forgetClosedAccounts } from 'src/users/close-account';
import { MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { TOKEN_REFUSED } from 'src/whatsapp/send-error';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type {
  AssignUsersDto,
  CreateWhatsAppNumberDto,
  MetaProblem,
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
  /** Used next to the WhatsApp Business app. */
  onPhoneApp?: boolean;
  metaLink?: MetaLink;
}

const NUMBER_INCLUDE = {
  assignments: true,
  phoneImport: true,
  _count: { select: { conversations: { where: { phoneBookName: { not: null } } } } },
} satisfies Prisma.WhatsAppNumberInclude;
type NumberRow = Prisma.WhatsAppNumberGetPayload<{ include: typeof NUMBER_INCLUDE }>;

/** What a fresh import of a phone's names and older chats starts with. */
const newImport = (startedAt: Date) => ({
  startedAt,
  contactsState: ImportState.WAITING,
  contactsRequestId: null,
  historyState: ImportState.WAITING,
  historyRequestId: null,
  attempts: 0,
  nextTryAt: startedAt,
  progress: 0,
  messages: 0,
  skippedMessages: 0,
  pieces: {},
  holdUntil: new Date(startedAt.getTime() + HOLD_MS),
  lastEventAt: null,
  finishedAt: null,
});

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
      include: NUMBER_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return numbers.map((n) =>
      this.toDto(n, n.assignments.map((a) => a.userId)),
    );
  }

  /**
   * Connect a Meta number from details an admin typed in. IDs are not secret, so Meta must first
   * confirm that the token may use the number. It is saved before Meta may send its messages, so that none
   * comes for a number we do not know, and counts as connected only once we know that they arrive here.
   * Throws NumberDeletedError as receiveFromMeta does.
   */
  async connectMeta(organizationId: string, dto: CreateWhatsAppNumberDto): Promise<WhatsAppNumberDto> {
    const phone = await this.whatsapp.findMetaPhone(dto.wabaId, dto.phoneNumberId, dto.accessToken);
    const displayPhone = phone?.displayPhone ?? dto.displayPhone;
    await this.assertPhoneIsNew(organizationId, displayPhone);
    if (!phone) return this.create(organizationId, { ...dto, displayPhone }); // nothing is real in stub mode
    const link = { isConnected: false, metaLink: MetaLink.NOT_SUBSCRIBED };
    const number = await this.create(organizationId, { ...dto, displayPhone, ...link });
    try {
      const problem = await this.receiveFromMeta(organizationId, number.id);
      return { ...number, isConnected: !problem, metaLink: problem ?? MetaLink.RECEIVING };
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      // Saved, and shown as not connected, so people can try this step again.
      this.logger.warn(`Meta did not say whether number ${number.id} gets messages: ${(err as Error).message}`);
      return number;
    }
  }

  /**
   * Ask Meta to send us the messages of a number that was added with typed-in details. Returns what is in
   * the way, or null when they arrive. Throws when Meta does not answer, and NumberDeletedError when the
   * number was deleted in the meantime. Safe to repeat.
   */
  async receiveFromMeta(organizationId: string, id: string): Promise<MetaProblem | null> {
    const number = await this.getOrThrow(organizationId, id);
    if (!isTypedIn(number) || !number.wabaId) {
      throw new BadRequestException('This number is connected in another way');
    }
    const token = this.credentials.decrypt(number.accessToken);
    let link: MetaLink;
    try {
      await this.whatsapp.subscribeToMeta(number.wabaId, token);
      const isOurs = await this.whatsapp.isSubscribedAtMeta(number.wabaId, token);
      if (isOurs === null) {
        // A message may have proved it already, also just now.
        const { isConnected } = await this.getOrThrow(organizationId, id);
        link = isConnected ? MetaLink.RECEIVING : MetaLink.UNCONFIRMED;
      } else link = isOurs ? MetaLink.RECEIVING : MetaLink.OTHER_APP;
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) {
        await this.assertNotDeleted(number);
        throw err;
      }
      link = err.code === TOKEN_REFUSED ? MetaLink.TOKEN_REFUSED : MetaLink.META_REFUSED;
    }
    if (!(await this.setMetaLink(number, link))) await this.assertNotDeleted(number);
    return link === MetaLink.RECEIVING ? null : (link as MetaProblem);
  }

  private async assertNotDeleted(number: WhatsAppNumber): Promise<void> {
    if ((await this.prisma.whatsAppNumber.count({ where: { id: number.id } })) === 0) throw new NumberDeletedError(number);
  }

  /**
   * An event from Meta, signed for our app, proves that messages of this number arrive here. It says
   * nothing about the access token: they also arrive when that no longer works.
   */
  async confirmReceiving(number: WhatsAppNumber): Promise<void> {
    if (!isTypedIn(number)) return;
    if (number.metaLink === MetaLink.RECEIVING || number.metaLink === MetaLink.TOKEN_REFUSED) return;
    await this.setMetaLink(number, MetaLink.RECEIVING, { metaLink: number.metaLink });
  }

  /**
   * Meta answered a request for this number with TOKEN_REFUSED. A new token helps for numbers added with
   * Meta details, so those now offer "Reconnect". Returns whether this is such a number.
   */
  async tokenRefused(number: WhatsAppNumber): Promise<boolean> {
    if (!isTypedIn(number)) return false;
    if (await this.setMetaLink(number, MetaLink.TOKEN_REFUSED)) {
      this.logger.warn(`Meta no longer accepts the access token of number ${number.id}`);
    }
    return true;
  }

  /**
   * For a number from before we kept its MetaLink: look whether Meta sends us its messages, and change
   * nothing there. Throws when Meta does not answer.
   */
  async checkMetaLink(number: WhatsAppNumber): Promise<void> {
    if (!isTypedIn(number) || !number.wabaId) return;
    let link: MetaLink;
    try {
      const isOurs = await this.whatsapp.isSubscribedAtMeta(number.wabaId, this.credentials.decrypt(number.accessToken));
      if (isOurs === null) return;
      link = isOurs ? MetaLink.RECEIVING : MetaLink.NOT_SUBSCRIBED;
    } catch (err) {
      if (!(err instanceof MetaRefusedError)) throw err;
      // Any other refusal does not say that something is wrong with the number, and people may be using it.
      if (err.code !== TOKEN_REFUSED) return;
      link = MetaLink.TOKEN_REFUSED;
    }
    await this.setMetaLink(number, link, { metaLink: null });
  }

  /**
   * The only place that changes a MetaLink. `number` is as it was when Meta was asked: a token that was
   * replaced since then is not judged by an answer about the old one.
   */
  private async setMetaLink(
    { id, organizationId, accessToken }: WhatsAppNumber,
    metaLink: MetaLink,
    only: Pick<Prisma.WhatsAppNumberWhereInput, 'metaLink'> = {},
  ): Promise<boolean> {
    const isConnected = metaLink === MetaLink.RECEIVING;
    const { count } = await this.prisma.whatsAppNumber.updateMany({
      where: { id, organizationId, accessToken, ...only },
      data: { metaLink, isConnected },
    });
    if (count > 0) this.realtime.emitNumberUpdated(organizationId, id);
    return count > 0;
  }

  async assertNotConnected(phoneNumberId: string): Promise<void> {
    const exists = await this.prisma.whatsAppNumber.findUnique({ where: { phoneNumberId } });
    if (exists) throw alreadyConnected();
  }

  /**
   * Saves a number. The caller must first prove that this workspace may use it. A workspace adds its
   * numbers one after another, so that one phone cannot get in twice, for example with a QR code and with
   * Meta details at the same moment.
   */
  async create(organizationId: string, dto: CreateNumberInput): Promise<WhatsAppNumberDto> {
    await this.assertNotConnected(dto.phoneNumberId);

    const { provider, externalId, accessToken, ...rest } = dto;
    const number = await this.prisma
      .$transaction(async (tx) => {
        // Not a full lock: new chats and messages of the workspace need not wait.
        await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${organizationId} FOR NO KEY UPDATE`;
        await this.assertPhoneIsNew(organizationId, dto.displayPhone, tx);
        return tx.whatsAppNumber.create({
          data: {
            organizationId,
            provider: provider ?? WhatsAppProvider.META,
            externalId,
            accessToken: this.credentials.encrypt(accessToken),
            color: await this.leastUsedColor(organizationId, tx),
            ...rest,
          },
          include: NUMBER_INCLUDE,
        });
      })
      .catch((err: unknown) => {
        // Two people connected it at the same moment.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw alreadyConnected();
        throw err;
      });
    this.realtime.emitNumberUpdated(organizationId, number.id);
    return this.toDto(number, []);
  }

  /** Numbers for this phone in any workspace. Only to decide who may connect it, never to show. */
  async findByPhone(phoneNumberId: string, displayPhone: string): Promise<WhatsAppNumber[]> {
    const digits = displayPhone.replace(/\D/g, '');
    const found = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "WhatsAppNumber"
      WHERE "phoneNumberId" = ${phoneNumberId}
        OR regexp_replace("displayPhone", '[^0-9]', '', 'g') = ${digits}`;
    return this.prisma.whatsAppNumber.findMany({ where: { id: { in: found.map((n) => n.id) } } });
  }

  /**
   * A number used next to the phone app goes through three steps, so that we never receive messages for
   * a number we do not know: save it, let Meta send its events, then `finishLink`. Until then it is not
   * connected and has no unlinkReason. This is the first step for a number that was connected before. The
   * row stays, and so do its chats, staff and colour. Meta may have given the number new ids.
   */
  startLinkAgain(
    organizationId: string,
    id: string,
    ids: Pick<WhatsAppNumber, 'phoneNumberId' | 'wabaId' | 'displayPhone' | 'accessToken'>,
  ): Promise<WhatsAppNumberDto> {
    return this.write(organizationId, id, { ...ids, unlinkReason: null });
  }

  /** Meta sends events now, so the number is connected and its import can start. */
  finishLink(organizationId: string, id: string, since: Date): Promise<WhatsAppNumberDto> {
    const fresh = newImport(since);
    return this.write(organizationId, id, {
      isConnected: true,
      linkChangedAt: since,
      unlinkReason: null,
      heldNames: { deleteMany: {} },
      phoneImport: { upsert: { create: { organizationId, ...fresh }, update: fresh } },
    });
  }

  /** Meta did not agree. Put the number back as it was, or remove it when it was new. */
  async cancelLink(organizationId: string, id: string, before: WhatsAppNumber | null): Promise<void> {
    if (!before) return this.remove(organizationId, id);
    const { phoneNumberId, wabaId, displayPhone, accessToken, unlinkReason } = before;
    await this.prisma.whatsAppNumber.updateMany({
      where: { id, organizationId },
      data: { phoneNumberId, wabaId, displayPhone, accessToken, unlinkReason }, // the token is still encrypted
    });
    this.realtime.emitNumberUpdated(organizationId, id);
  }

  /** Record that the link between a number and its phone app ended, or works again. */
  async setLink(
    number: WhatsAppNumber,
    isConnected: boolean,
    linkChangedAt: Date,
    unlinkReason: UnlinkReason | null = null,
  ): Promise<WhatsAppNumberDto> {
    // Names of people without a chat are kept only while an import runs.
    if (!isConnected) await emptyHold(this.prisma, number.id);
    return this.write(number.organizationId, number.id, { isConnected, linkChangedAt, unlinkReason });
  }

  /** One phone twice would split its chats over two numbers. */
  async assertPhoneIsNew(
    organizationId: string,
    displayPhone: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const digits = displayPhone.replace(/\D/g, '');
    const numbers = await db.whatsAppNumber.findMany({
      where: { organizationId },
      select: { displayName: true, displayPhone: true, provider: true, isConnected: true },
    });
    const same = numbers.find((n) => n.displayPhone.replace(/\D/g, '') === digits);
    if (same) {
      const canReconnect = same.provider === WhatsAppProvider.UNOFFICIAL && !same.isConnected;
      throw new ConflictException(
        `This phone is already in your numbers as “${same.displayName}”. ` +
          (canReconnect ? 'Choose Reconnect there to link it again.' : 'Nothing was added.'),
      );
    }
  }

  private async leastUsedColor(organizationId: string, db: Prisma.TransactionClient): Promise<NumberColor> {
    const used = await db.whatsAppNumber.groupBy({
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
    data: Omit<Prisma.WhatsAppNumberUncheckedUpdateInput, 'accessToken'> & { accessToken?: string },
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
      include: NUMBER_INCLUDE,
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
        await forgetClosedAccounts(tx);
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
      include: NUMBER_INCLUDE,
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

  private toDto(n: NumberRow, assignedUserIds: string[]): WhatsAppNumberDto {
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
      metaLink: n.metaLink,
      phoneApp: n.onPhoneApp
        ? {
            unlinkReason: n.unlinkReason,
            historyState: n.phoneImport?.historyState ?? ImportState.WAITING,
            progress: n.phoneImport?.progress ?? 0,
            messages: n.phoneImport?.messages ?? 0,
            skippedMessages: n.phoneImport?.skippedMessages ?? 0,
            finishedAt: n.phoneImport?.finishedAt ?? null,
            namesState: n.phoneImport?.contactsState ?? ImportState.WAITING,
            names: n._count.conversations,
          }
        : null,
      createdAt: n.createdAt,
      assignedUserIds,
    };
  }
}

/**
 * The number was deleted while Meta was asked for its messages, so Meta may send them from now on. Whoever
 * asked has to end that with PhoneAppService.stopAfterDelete.
 */
export class NumberDeletedError extends NotFoundException {
  constructor(readonly number: WhatsAppNumber) {
    super('WhatsApp number not found');
  }
}

/** Added with IDs and a token from Meta. Those from Meta's own signup window look the same to us. */
export const isTypedIn = (n: Pick<WhatsAppNumber, 'provider' | 'onPhoneApp'>): boolean =>
  n.provider === WhatsAppProvider.META && !n.onPhoneApp;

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
