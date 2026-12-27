import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApprovedCategory, ApprovedPurpose, Prisma, Role, WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { ApprovedMessagesService } from 'src/approved-messages/approved-messages.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { DailyLimitService } from 'src/approved-messages/daily-limit.service';
import { isAdvertising, mayUse, stateOf } from 'src/approved-messages/state';
import { isInUnitedStates } from 'src/approved-messages/united-states';
import { RateLimitService, type Limit } from 'src/common/rate-limit/rate-limit.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { visibleConversationsWhere } from 'src/conversations/conversation-visibility';
import { ConversationsService, personFilter } from 'src/conversations/conversations.service';
import { isHidden, shownContact } from 'src/conversations/hidden-number';
import { sameNumber } from 'src/conversations/same-number';
import { ApprovedSendingService } from 'src/messages/approved-sending.service';
import { MessagesService, NO_CHAT_WITH, type FirstTo } from 'src/messages/messages.service';
import { PrismaService } from 'src/prisma/prisma.service';
import type { LookUpDto, NewChatDto, NewChatOptionsDto, OtherChatDto, PermissionDto, PersonDto, StartChatDto, StartedChatDto } from './new-chat.dto';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Different phone numbers that one person may look up. The same one again is free for a day. */
const PER_HOUR = 30;
const PER_DAY = 100;
const PEOPLE = 5;
/** One person can have a chat with each of our numbers, so more are read than are shown. */
const CHATS_READ = 40;

const BY_NEWEST = [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }] satisfies Prisma.ConversationOrderByWithRelationInput[];
const whereItIs = (c: { id: string; whatsappNumberId: string }): OtherChatDto => ({ conversationId: c.id, whatsappNumberId: c.whatsappNumberId });

/** A QR number that this agent does not work on can be somebody's private phone. */
const notPrivateTo = ({ organizationId, userId }: AuthenticatedUser): Prisma.WhatsAppNumberWhereInput => ({
  OR: [{ provider: { not: WhatsAppProvider.UNOFFICIAL } }, { assignments: { some: { organizationId, userId } } }],
});

/**
 * The digits of a number that can exist. Whether one like it is in use yet is not ours to say, because new kinds come up:
 * the page asks about those. Null when it cannot be a phone number.
 */
function waIdOf(phone: string): string | null {
  // WhatsApp shows Mexican mobiles as +52 1 and ten digits. Only the ten are the number.
  const read = parsePhoneNumberFromString(phone.replace(/^\+52\D*1(?=(?:\D*\d){10}\D*$)/, '+52'));
  return read?.isPossible() && /^\+\d{7,15}$/.test(read.number) ? read.number.slice(1) : null;
}

/**
 * Writing to somebody first: who can do that from which number, and what they may learn about chats of others.
 * MessagesService sends the first message and has the last word on everything that can change meanwhile.
 */
@Injectable()
export class NewChatsService {
  private readonly logger = new Logger(NewChatsService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly messages: MessagesService,
    private readonly sending: ApprovedSendingService,
    private readonly approved: ApprovedSyncService,
    private readonly messagesOf: ApprovedMessagesService,
    private readonly dailyLimit: DailyLimitService,
    private readonly rate: RateLimitService,
  ) {}

  /** Without approved messages and QR numbers there is no way to write first. */
  private checkIsOn(): void {
    if (!this.approved.isOn && !this.config.get('UNOFFICIAL_ENABLED', { infer: true })) throw new NotFoundException();
  }

  async people(user: AuthenticatedUser, q: string): Promise<PersonDto[]> {
    this.checkIsOn();
    const about = personFilter(q);
    if (!about) return [];
    const chats = await this.prisma.conversation.findMany({
      where: { AND: [visibleConversationsWhere(user), about] },
      include: { contact: true },
      orderBy: BY_NEWEST,
      take: CHATS_READ,
    });
    const ids = [...new Set(chats.map((c) => c.contactId))].slice(0, PEOPLE);
    return ids.map((id) => {
      const theirs = chats.filter((c) => c.contactId === id);
      return { contact: shownContact(theirs[0]!, false), chats: theirs.map(whereItIs) };
    });
  }

  /** What this person can write to somebody new, from each official number they work on. Unlike the settings page it tells everybody what is still in the way. */
  async options(user: AuthenticatedUser): Promise<NewChatOptionsDto> {
    this.checkIsOn();
    if (!this.approved.isOn) return { isKnown: true, numbers: [] };
    const { organizationId, userId } = user;
    const found = await this.prisma.whatsAppNumber.findMany({
      where: {
        organizationId, provider: WhatsAppProvider.META, wabaId: { not: null },
        ...(user.role === Role.AGENT && { assignments: { some: { organizationId, userId } } }),
      },
      select: { id: true, wabaId: true },
    });
    const wabaIds = [...new Set(found.map((n) => n.wabaId!))];
    const now = new Date();
    const [isKnown, all, reached] = await Promise.all([
      this.messagesOf.isKnownTo(user),
      this.prisma.approvedMessage.findMany({
        // Asking for a phone number is only for customers who hide theirs.
        where: { organizationId, wabaId: { in: wabaIds }, OR: [{ purpose: null }, { purpose: { not: ApprovedPurpose.ASK_NUMBER } }] },
        orderBy: { name: 'asc' },
      }),
      Promise.all(wabaIds.map((wabaId) => this.dailyLimit.isReached({ organizationId, wabaId }, ''))),
    ]);
    return {
      isKnown,
      numbers: found.map((n) => ({
        whatsappNumberId: n.id,
        limitReached: reached[wabaIds.indexOf(n.wabaId!)]!,
        messages: all.filter((m) => m.wabaId === n.wabaId).map((m) => {
          const state = stateOf(m, now);
          const isAd = isAdvertising(m, now);
          const canSend = mayUse(state);
          return {
            id: m.id, name: m.name, purpose: m.purpose, state, isAdvertising: isAd,
            text: canSend ? m.text : '',
            examples: canSend ? (m.examples as Record<string, string>) : {},
            turns: !isAd && m.comingCategory === ApprovedCategory.MARKETING,
            changesAt: isAd ? null : m.comingAt,
            pausedUntil: state === 'paused' && m.pausedUntil && m.pausedUntil > now ? m.pausedUntil : null,
          };
        }),
      })),
    };
  }

  async lookUp(user: AuthenticatedUser, dto: NewChatDto): Promise<LookUpDto> {
    this.checkIsOn();
    const number = await this.numberOf(user, dto.whatsappNumberId);
    const to = await this.recipient(user, dto);
    const found = await this.find(user, number, to);
    // Without the phone number: whoever reads the log must not learn it.
    this.logger.log(`Look-up by ${user.userId} for number ${number.id}: ${found.kind}`);
    return found;
  }

  async start(user: AuthenticatedUser, dto: StartChatDto): Promise<StartedChatDto> {
    this.checkIsOn();
    const number = await this.numberOf(user, dto.whatsappNumberId);
    const to = await this.recipient(user, dto);
    if ('waId' in to && (await this.ownNumber(user, to.waId))) {
      throw new ConflictException('Nothing was sent, because this number belongs to your own company.');
    }
    const { text, clientId, approvedMessageId, values = {}, isAdvertising = false } = dto;
    const { organizationId, userId } = user;
    return this.messages.startChat(
      user,
      number.id,
      'waId' in to ? { ...to, name: dto.name } : to,
      approvedMessageId ? { approvedMessageId, values, isAdvertising, text, clientId } : { text, clientId },
      (tx, { contactId }) => tx.contactPermission.create({ data: { organizationId, contactId, userId, whatsappNumberId: number.id } }),
    );
  }

  /** The newest one for each number, the number of this chat first. Agents learn of none for a number that they do not work on: not who wrote from it either. */
  async permissions(user: AuthenticatedUser, conversationId: string): Promise<PermissionDto[]> {
    const { userId } = user;
    const { organizationId, contactId, whatsappNumberId } = await this.conversations.loadCurrent(user, conversationId);
    const found = await this.prisma.contactPermission.findMany({
      where: { organizationId, contactId, ...(user.role === Role.AGENT && { OR: [{ userId }, { whatsappNumberId }, { whatsappNumber: { assignments: { some: { organizationId, userId } } } }] }) },
      include: { user: { select: { name: true } } },
      orderBy: { at: 'desc' },
      distinct: ['whatsappNumberId'],
    });
    const isHere = (p: { whatsappNumberId: string | null }): number => Number(p.whatsappNumberId === whatsappNumberId);
    return found
      .sort((a, b) => isHere(b) - isHere(a))
      .map((p) => ({ at: p.at, userId: p.userId, name: p.user?.name ?? null, whatsappNumberId: p.whatsappNumberId }));
  }

  /** WhatsApp can block a QR number for writing to strangers, so only owners and admins write first from one. */
  private async numberOf(user: AuthenticatedUser, id: string): Promise<WhatsAppNumber> {
    const { organizationId } = user;
    const number = await this.prisma.whatsAppNumber.findFirst({ where: { id, organizationId } });
    if (!number) throw new NotFoundException();
    if (!(await this.conversations.userCanAccess(user, { organizationId, whatsappNumberId: id, assignment: null }))) {
      throw new ForbiddenException(`You do not work on this number, so you cannot write from it.`);
    }
    if (number.provider === WhatsAppProvider.UNOFFICIAL && user.role === Role.AGENT) {
      throw new ForbiddenException(`Only owners and admins write first from ${number.displayName}.`);
    }
    return number;
  }

  /** Each other phone number counts, so nobody can go through a list of them to learn who our customers are. */
  private async recipient(user: AuthenticatedUser, { phone, contactId, chatId }: NewChatDto): Promise<FirstTo> {
    if (contactId) return { contactId: await this.contactNow(user, contactId, chatId) };
    const waId = waIdOf(phone ?? '');
    if (!waId) throw new BadRequestException('Enter a complete phone number, with its country code.');
    const key = `${user.organizationId} ${user.userId}`;
    const place = `new chat ${key} ${sameNumber(waId).sort()[0]}`;
    if (await this.rate.isRemembered(place)) return { waId };
    const limit = { key, isStrict: true } satisfies Partial<Limit>;
    await this.rate.hit([
      { ...limit, name: 'look-up-hour', max: PER_HOUR, windowMs: HOUR, message: (wait) => `You looked up many numbers. Wait ${wait}, then try again.` },
      { ...limit, name: 'look-up-day', max: PER_DAY, windowMs: DAY, message: () => 'You looked up as many numbers today as one person can. Try again tomorrow.' },
    ]);
    await this.rate.remember(place, DAY);
    return { waId };
  }

  /** When two chats of one customer become one, one of the contacts goes. The chat still leads to the other one. */
  private async contactNow(user: AuthenticatedUser, contactId: string, chatId?: string): Promise<string> {
    if (!chatId || (await this.prisma.contact.count({ where: { id: contactId, organizationId: user.organizationId } }))) return contactId;
    const chat = await this.conversations.loadCurrent(user, chatId).catch((err: unknown) => {
      if (err instanceof NotFoundException || err instanceof ForbiddenException) return null;
      throw err;
    });
    return chat?.contactId ?? contactId;
  }

  /**
   * About chats of others it says only that there is one, on this number or on another. Never who has it, on which
   * number or what was written.
   */
  private async find(user: AuthenticatedUser, number: WhatsAppNumber, to: FirstTo): Promise<LookUpDto> {
    const { organizationId } = user;
    const nobody = { chats: [], isElsewhere: false, contact: null, ownNumberId: null, isInUnitedStates: 'waId' in to && isInUnitedStates(to, null) };
    const own = 'waId' in to && (await this.ownNumber(user, to.waId));
    if (own) return { ...nobody, kind: 'OWN', ownNumberId: own.isTheirs ? own.id : null };

    const contact: Prisma.ContactWhereInput = 'waId' in to ? { waId: { in: sameNumber(to.waId) } } : { id: to.contactId };
    const open = await this.prisma.conversation.findMany({
      where: { AND: [visibleConversationsWhere(user), { contact }] },
      include: { contact: true },
      orderBy: BY_NEWEST,
    });
    const known = open[0];
    // Somebody whom this person cannot see. An id is not a way to ask about them.
    if ('contactId' in to && !known) throw new NotFoundException(NO_CHAT_WITH);
    const about = known
      ? { ...nobody, contact: shownContact(known, false), chats: open.map(whereItIs), isInUnitedStates: isInUnitedStates(known.contact, known.customerUserId) }
      : nobody;
    const here = open.find((c) => c.whatsappNumberId === number.id);
    if (here) return { ...about, kind: 'OPEN' };
    if (await this.prisma.conversation.count({ where: { organizationId, whatsappNumberId: number.id, contact } })) {
      return { ...about, kind: 'TEAMMATE' };
    }
    if (known) {
      const isOutOfReach = isHidden(known.contact) && !(await this.sending.idFor(number, known.contactId));
      return { ...about, kind: isOutOfReach ? 'HIDDEN' : 'NEW' };
    }
    return { ...about, kind: 'NEW', isElsewhere: await this.hasTeammate(user, contact) };
  }

  /** Two people should not write to the same customer without knowing it. A QR number of somebody else can be a private phone, so nothing is said about that. */
  private async hasTeammate(user: AuthenticatedUser, contact: Prisma.ContactWhereInput): Promise<boolean> {
    const { organizationId, role } = user;
    const whatsappNumber = role === Role.AGENT ? notPrivateTo(user) : undefined;
    return (await this.prisma.conversation.count({ where: { organizationId, contact, whatsappNumber } })) > 0;
  }

  /** One of our own numbers. Not a word to an agent about a QR number of somebody else, which can be a private phone. */
  private async ownNumber(user: AuthenticatedUser, waId: string): Promise<{ id: string; isTheirs: boolean } | null> {
    const { organizationId, userId } = user;
    const [own] = await this.prisma.$queryRaw<{ id: string; provider: WhatsAppProvider; isStaff: boolean }[]>`
      SELECT n."id", n."provider"::text AS "provider",
        EXISTS (SELECT 1 FROM "NumberAssignment" a WHERE a."whatsappNumberId" = n."id" AND a."userId" = ${userId}) AS "isStaff"
      FROM "WhatsAppNumber" n
      WHERE n."organizationId" = ${organizationId}
        AND regexp_replace(n."displayPhone", '[^0-9]', '', 'g') IN (${Prisma.join(sameNumber(waId))})
      ORDER BY "isStaff" DESC
      LIMIT 1`;
    if (!own) return null;
    const isTheirs = user.role !== Role.AGENT || own.isStaff;
    return isTheirs || own.provider !== WhatsAppProvider.UNOFFICIAL ? { id: own.id, isTheirs } : null;
  }
}
