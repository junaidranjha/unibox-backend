import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApprovedCategory, ApprovedStatus, Role, WhatsAppProvider, type ApprovedMessage, type Prisma } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import { MetaLimitedError, MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import type { ApprovedMessageDto, ApprovedMessagesDto, CreateApprovedMessageDto, SendApprovedMessageDto } from './approved-message.dto';
import { ApprovedSyncService, lacksRight } from './approved-sync.service';
import { DailyLimitService } from './daily-limit.service';
import { afterLateAnswer, afterSending, askedCategoryOf, FRESH, isAdvertising, mayUse, newCheck, stateOf } from './state';
import { blanksOf, preparedMessages, problemWith, sameWords, templateName, toTemplate } from './text';
import { activeWarning } from './warnings';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** So many Meta allows a business it has not verified. */
const MAX_MESSAGES = 250;
const withPeople = {
  adAllowedBy: { select: { id: true, name: true } },
  openedBy: { select: { id: true, name: true } },
} satisfies Prisma.ApprovedMessageInclude;
type WithPeople = Prisma.ApprovedMessageGetPayload<{ include: typeof withPeople }>;

/** Meta's reasons for not even taking a message. Its own words are for developers. */
const NOT_TAKEN: Record<number, string> = {
  2388019: 'This Meta account has as many approved messages as WhatsApp allows. Delete one first.',
  2388040: 'WhatsApp says this text is too long. Make it shorter.',
  2388072: 'WhatsApp could not read this text. Look at its blanks.',
  2388293: 'WhatsApp refuses this many blanks for so few words. Add words, or remove a blank.',
  2388299: 'WhatsApp refuses a message that starts or ends with a blank.',
};
const NO_RIGHT =
  'Meta does not let us do this with the access token of these numbers. It needs the right “whatsapp_business_management”. Whoever set up these numbers at Meta can make a new token with this right.';

/** Approved messages: what people see, make, allow and delete. ApprovedSyncService follows what Meta does. */
@Injectable()
export class ApprovedMessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
    private readonly sync: ApprovedSyncService,
    private readonly dailyLimit: DailyLimitService,
  ) {}

  /** Owners and admins see everything, agents only what they may use on a number they see. */
  async list(user: AuthenticatedUser): Promise<ApprovedMessagesDto> {
    const { organizationId } = user;
    const isManager = user.role !== Role.AGENT;
    const [numbers, managers] = await Promise.all([
      this.prisma.whatsAppNumber.findMany({
        where: { AND: [visibleNumbersWhere(user), { provider: WhatsAppProvider.META, wabaId: { not: null } }] },
        select: { wabaId: true, isConnected: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.membership.findMany({
        where: { organizationId, role: { in: [Role.OWNER, Role.ADMIN] } },
        select: { user: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const wabaIds = [...new Set(numbers.map((n) => n.wabaId!))];
    if (isManager) for (const wabaId of wabaIds) await this.prepare(organizationId, wabaId);

    const [messages, accounts] = await Promise.all([
      this.prisma.approvedMessage.findMany({
        where: { organizationId, wabaId: { in: wabaIds } },
        include: withPeople,
        orderBy: { name: 'asc' },
      }),
      this.prisma.approvedAccount.findMany({ where: { organizationId, wabaId: { in: wabaIds } } }),
    ]);
    const now = new Date();
    if (isManager) {
      // The daily read failed. Perhaps somebody has just put that right, so ask again now. Not in the hour that
      // we wait when Meta wants fewer requests, and not when we tried a few minutes ago.
      const missed = accounts.filter((a) => {
        const wait = a.nextReadAt.getTime() - now.getTime();
        const isLate = now.getTime() - (a.lastReadAt ?? a.createdAt).getTime() > 25 * HOUR;
        return isLate && wait > HOUR && wait < DAY - 10 * MINUTE;
      });
      const canAsk = missed.filter((a) => numbers.some((n) => n.wabaId === a.wabaId && n.isConnected));
      await Promise.all(canAsk.map((a) => this.sync.readBefore(a, now)));
    }
    return {
      managers: managers.map((m) => m.user.name),
      accounts: await Promise.all(wabaIds.map(async (wabaId) => {
        const own = messages.filter((m) => m.wabaId === wabaId);
        const account = accounts.find((a) => a.wabaId === wabaId);
        const askedAt = account?.lastReadAt ?? account?.createdAt;
        const isLongAgo = own.some((m) => m.sentAt && now.getTime() - m.sentAt.getTime() > 2 * DAY)
          && !!askedAt && now.getTime() - askedAt.getTime() > 2 * DAY;
        return {
          wabaId,
          messages: own.map((m) => toDto(m, now, isManager)).filter((m) => isManager || mayUse(m.state)),
          unknownSince: isManager && isLongAgo ? askedAt : null,
          warning: isManager && account ? activeWarning(account, now) : null,
          limit: isManager && account ? await this.dailyLimit.of(account) : null,
        };
      })),
    };
  }

  async isKnownTo({ organizationId, userId }: AuthenticatedUser): Promise<boolean> {
    return !!(await this.prisma.membership.findFirst({ where: { organizationId, userId, approvedSeenAt: { not: null } }, select: { id: true } }));
  }

  /** This person was told what approved messages are, so the app need not say it again. */
  async seen({ organizationId, userId }: AuthenticatedUser): Promise<void> {
    await this.prisma.membership.updateMany({ where: { organizationId, userId, approvedSeenAt: null }, data: { approvedSeenAt: new Date() } });
  }

  /** Make a message and send it to be approved. */
  async create(user: AuthenticatedUser, dto: CreateApprovedMessageDto): Promise<ApprovedMessageDto> {
    const { organizationId } = user;
    const { wabaId } = dto;
    const number = await this.prisma.whatsAppNumber.findFirst({
      where: { organizationId, wabaId, provider: WhatsAppProvider.META },
    });
    if (!number) throw new NotFoundException('These numbers are not in your workspace any more.');
    await this.prepare(organizationId, wabaId);
    return this.send(user, dto, wabaId, null, dto.purpose ?? null);
  }

  /** Send a prepared message, or a new text for one that WhatsApp refused or counts as advertising. */
  async resend(user: AuthenticatedUser, id: string, dto: SendApprovedMessageDto): Promise<ApprovedMessageDto> {
    const m = await this.find(user, id);
    // The row can hold only one old template, so the one before it has to be gone first.
    if (m.metaId && m.oldMetaId) {
      await this.sync.forgetOld(m);
      if ((await this.find(user, id)).oldMetaId) {
        throw new ServiceUnavailableException('WhatsApp has not deleted the text before this one yet. Try again in a few minutes.');
      }
    }
    return this.send(user, dto, m.wabaId, id, m.purpose);
  }

  /** Let the team use it although it is, or will be, advertising. */
  async allow(user: AuthenticatedUser, id: string): Promise<ApprovedMessageDto> {
    const m = await this.find(user, id);
    if (!m.adAllowedAt) {
      if (!['decide', 'turns'].includes(stateOf(m, new Date()))) throw new ConflictException(CHANGED);
      await this.update(m, { adAllowedAt: new Date(), adAllowedById: user.userId });
    }
    return this.shown(user, id);
  }

  /** Take that back. */
  async stop(user: AuthenticatedUser, id: string): Promise<ApprovedMessageDto> {
    const m = await this.find(user, id);
    if (m.adAllowedAt) await this.update(m, { adAllowedAt: null, adAllowedById: null });
    return this.shown(user, id);
  }

  /**
   * Somebody opened Meta's page, where a new check of the category can be asked for. Meta tells nobody
   * whether they did, so this is all we know.
   */
  async opened(user: AuthenticatedUser, id: string): Promise<ApprovedMessageDto> {
    const m = await this.find(user, id);
    if (!newCheck(m, new Date())) throw new ConflictException(CHANGED);
    await this.update(m, { openedAt: new Date(), openedById: user.userId });
    return this.shown(user, id);
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const m = await this.find(user, id);
    if (m.status === ApprovedStatus.SENDING) {
      throw new ConflictException('WhatsApp has not answered yet whether it has this message. Try again in a few minutes.');
    }
    // Meta does not delete what it switched off, and archived ones go by themselves.
    const isAtMeta = ![ApprovedStatus.DRAFT, ApprovedStatus.DISABLED, ApprovedStatus.ARCHIVED, ApprovedStatus.GONE].some((s) => s === m.status);
    // The old one first: if that fails, the message is still as it was. Nothing may stay at Meta that nobody here knows.
    if (m.oldMetaId && m.oldMetaName) await this.removeAtMeta(m, m.oldMetaId, m.oldMetaName);
    if (isAtMeta && m.metaId && m.metaName) await this.removeAtMeta(m, m.metaId, m.metaName);
    const { count } = await this.prisma.approvedMessage.deleteMany({
      where: { id, organizationId: user.organizationId, metaName: m.metaName },
    });
    if (count === 0) throw new ConflictException(CHANGED); // somebody sent a new text meanwhile
    await this.sync.tell(null, m);
  }

  private async removeAtMeta(m: ApprovedMessage, metaId: string, metaName: string): Promise<void> {
    const { organizationId, wabaId } = m;
    try {
      await this.sync.withToken(m, (token) => this.whatsapp.deleteMetaTemplate(wabaId, token, metaId, metaName));
    } catch (err) {
      if (lacksRight(err)) throw new ConflictException(NO_RIGHT);
      if (err instanceof MetaRefusedError) {
        // Perhaps somebody deleted it at Meta before us, or it is one that Meta keeps.
        const list = await this.sync.withToken(m, (token) => this.whatsapp.metaTemplatesOf(wabaId, token)).catch(() => null);
        const found = list?.templates.find((t) => t.id === metaId);
        if (found ? ['DISABLED', 'ARCHIVED'].includes(found.status) : list?.isComplete) return;
        throw new ConflictException('WhatsApp did not delete this message. Try again in a few minutes.');
      }
      if (err instanceof ServiceUnavailableException) {
        await this.sync.readBefore({ organizationId, wabaId }, new Date());
        throw new ServiceUnavailableException('WhatsApp did not answer, so it may be deleted already. Look again in a minute.');
      }
      throw err;
    }
  }

  /**
   * Send a text to Meta. The row says SENDING before Meta is asked: if its answer gets lost, a later read of
   * its list finds the message by its name.
   */
  private async send(
    user: AuthenticatedUser,
    dto: SendApprovedMessageDto,
    wabaId: string,
    id: string | null,
    purpose: ApprovedMessage['purpose'],
  ): Promise<ApprovedMessageDto> {
    const { organizationId } = user;
    const text = dto.text.replace(/\r\n?/g, '\n');
    const examples = checked(text, dto.examples);
    const askedCategory = askedCategoryOf(purpose);
    const isAd = askedCategory === ApprovedCategory.MARKETING;
    // Nobody pays for advertising without having been told.
    if (isAd !== (dto.asAdvertising ?? false)) throw new ConflictException(CHANGED);

    const now = new Date();
    const content = {
      ...FRESH, name: dto.name, text, examples, language: dto.language, purpose, askedCategory, category: askedCategory,
      status: ApprovedStatus.SENDING, sentAt: now, metaName: templateName(dto.name),
      ...(isAd && { adAllowedAt: now, adAllowedById: user.userId }),
    };
    const { sent, before } = await this.prisma.$transaction(async (tx) => {
      // One at a time for this account, so that two people cannot send the same text.
      await tx.$queryRaw`SELECT 1 FROM "ApprovedAccount" WHERE "organizationId" = ${organizationId} AND "wabaId" = ${wabaId} FOR UPDATE`;
      const all = await tx.approvedMessage.findMany({ where: { organizationId, wabaId } });
      const old = id ? all.find((m) => m.id === id) : null;
      if (id && !old) throw new NotFoundException();
      if (old && !['draft', 'refused', 'decide'].includes(stateOf(old, now))) throw new ConflictException(CHANGED);
      if (!old && all.length >= MAX_MESSAGES) throw new BadRequestException(NOT_TAKEN[2388019]);
      assertNew(text, dto.language, all, old ?? null);
      await this.sync.readBefore({ organizationId, wabaId }, new Date(now.getTime() + 2 * MINUTE), tx);
      if (!old) return { sent: await tx.approvedMessage.create({ data: { organizationId, wabaId, ...content } }), before: null };
      const oldTemplate = old.metaId ? { oldMetaId: old.metaId, oldMetaName: old.metaName } : {};
      return { sent: await tx.approvedMessage.update({ where: { id: old.id }, data: { ...content, ...oldTemplate } }), before: old };
    });

    let answer: { id?: string; status?: string; category?: string } = {};
    try {
      const template = toTemplate(text, examples);
      answer = await this.sync.withToken({ organizationId, wabaId }, (token) =>
        this.whatsapp.createMetaTemplate(wabaId, token, {
          ...template, name: sent.metaName!, language: dto.language, category: isAd ? 'MARKETING' : 'UTILITY',
          asksForNumber: purpose === 'ASK_NUMBER',
        }),
      );
    } catch (err) {
      // Without an answer Meta may have it. Everything else means that it certainly does not.
      if (!(err instanceof ServiceUnavailableException) || err instanceof MetaLimitedError) {
        await this.undo(sent, before);
        throw whyNotTaken(err);
      }
    }
    const { id: metaId } = answer;
    if (metaId) {
      // An event can be faster than the answer, and is newer then.
      await this.sync.change(sent.id, (m) =>
        m.metaName !== sent.metaName ? null : m.status === ApprovedStatus.SENDING ? afterSending(m, { ...answer, id: metaId }) : afterLateAnswer(m, { ...answer, id: metaId }),
      );
      const saved = await this.prisma.approvedMessage.findFirst({ where: { id: sent.id, organizationId } });
      if (saved) await this.sync.forgetOld(saved);
      await this.sync.readBefore({ organizationId, wabaId }, new Date(Date.now() + 10 * MINUTE));
    } else {
      await this.sync.tell(before, sent);
    }
    return this.shown(user, sent.id);
  }

  /** Meta did not take it, so everything is as it was. The person still has the text on the screen. */
  private async undo(sent: ApprovedMessage, before: ApprovedMessage | null): Promise<void> {
    const where = { id: sent.id, metaName: sent.metaName };
    if (!before) await this.prisma.approvedMessage.deleteMany({ where });
    else {
      const { examples, ...rest } = before;
      await this.prisma.approvedMessage.updateMany({ where, data: { ...rest, examples: examples as Prisma.InputJsonValue } });
    }
  }

  /** The three messages every account starts with. Once: deleted ones do not come back. */
  private async prepare(organizationId: string, wabaId: string): Promise<void> {
    const known = await this.prisma.approvedAccount.findUnique({ where: { organizationId_wabaId: { organizationId, wabaId } } });
    if (known) return;
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.approvedAccount.createMany({
        data: { organizationId, wabaId, nextReadAt: new Date(Date.now() + DAY) },
        skipDuplicates: true,
      });
      if (count === 0) return; // somebody else was faster
      const { name } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } });
      await tx.approvedMessage.createMany({
        data: preparedMessages(name).map((m) => {
          const category = askedCategoryOf(m.purpose);
          return { organizationId, wabaId, language: 'en', category, askedCategory: category, ...m };
        }),
      });
    });
  }

  private async find({ organizationId }: AuthenticatedUser, id: string): Promise<ApprovedMessage> {
    const message = await this.prisma.approvedMessage.findFirst({ where: { id, organizationId } });
    if (!message) throw new NotFoundException('This message was deleted.');
    return message;
  }

  /** Save what a person decided, unless the message changed since they were shown it. */
  private async update(m: ApprovedMessage, data: Prisma.ApprovedMessageUncheckedUpdateManyInput): Promise<void> {
    const { id, organizationId, updatedAt } = m;
    const { count } = await this.prisma.approvedMessage.updateMany({ where: { id, organizationId, updatedAt }, data });
    if (count === 0) throw new ConflictException(CHANGED);
    await this.sync.tell(null, m);
  }

  private async shown({ organizationId }: AuthenticatedUser, id: string): Promise<ApprovedMessageDto> {
    const message = await this.prisma.approvedMessage.findFirst({ where: { id, organizationId }, include: withPeople });
    if (!message) throw new NotFoundException('This message was deleted.');
    return toDto(message, new Date(), true);
  }
}

const CHANGED = 'This message has changed. Look at it again.';

/** The example for each blank, or an error that says what is wrong with the text. */
function checked(text: string, given: Record<string, unknown>): Record<string, string> {
  const problem = problemWith(text);
  if (problem) throw new BadRequestException(problem);
  return Object.fromEntries(
    blanksOf(text).map((blank) => {
      const example = Object.hasOwn(given, blank) ? given[blank] : '';
      const value = typeof example === 'string' ? example.replace(/\s+/g, ' ').trim() : '';
      if (!value) throw new BadRequestException('WhatsApp needs an example for every blank.');
      if (value.length > 100) throw new BadRequestException('Use 100 characters at most for an example.');
      return [blank, value];
    }),
  );
}

/** Meta refuses a text that the account already has. */
function assertNew(text: string, language: string, all: ApprovedMessage[], old: ApprovedMessage | null): void {
  const atMeta = all.filter((m) => m.metaName && m.status !== ApprovedStatus.DRAFT && m.status !== ApprovedStatus.GONE);
  const twin = atMeta.find((m) => m.language === language && sameWords(m.text, text));
  if (!twin) return;
  throw new BadRequestException(
    twin.id === old?.id
      ? 'This is the text WhatsApp already answered. Change it first.'
      : `This is the same text as “${twin.name}”. WhatsApp refuses the same words twice. Change the text.`,
  );
}

function whyNotTaken(err: unknown): unknown {
  if (err instanceof MetaLimitedError) {
    return new ServiceUnavailableException('WhatsApp takes no more messages from this account for now. Try again in an hour.');
  }
  if (!(err instanceof MetaRefusedError)) return err;
  if (lacksRight(err)) return new ConflictException(NO_RIGHT);
  return new BadRequestException(
    NOT_TAKEN[err.subcode ?? 0] ?? 'WhatsApp did not take this message. Change the text, or try again later.',
  );
}

function toDto(m: WithPeople, now: Date, isManager: boolean): ApprovedMessageDto {
  const state = stateOf(m, now);
  const check = newCheck(m, now);
  const isOver = !!m.pausedUntil && m.pausedUntil <= now;
  const by = (at: Date | null, person: { id: string; name: string } | null): ApprovedMessageDto['allowed'] =>
    at && { at, userId: person?.id ?? null, name: person?.name ?? null };
  return {
    id: m.id,
    name: m.name,
    text: m.text,
    language: m.language,
    examples: m.examples as Record<string, string>,
    purpose: m.purpose,
    state,
    isAdvertising: isAdvertising(m, now),
    sentAt: isManager ? m.sentAt : null,
    changesAt: isManager && m.comingAt && m.comingAt > now ? m.comingAt : null,
    pausedUntil: isManager && !isOver ? m.pausedUntil : null,
    pauses: isManager ? m.pauses : 0,
    refusal: isManager && state === 'refused' ? { reason: m.refusedReason, advice: m.metaAdvice } : null,
    allowed: isManager ? by(m.adAllowedAt, m.adAllowedBy) : null,
    newCheck: isManager ? check : null,
    opened: isManager && check ? by(m.openedAt, m.openedBy) : null,
  };
}
