import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApprovedCategory, ApprovedPurpose, MessageDirection, WhatsAppProvider, type ApprovedMessage, type WhatsAppNumber } from '@prisma/client';
import type { ApprovedForChatDto } from 'src/approved-messages/approved-message.dto';
import { ApprovedMessagesService } from 'src/approved-messages/approved-messages.service';
import { ApprovedSyncService } from 'src/approved-messages/approved-sync.service';
import { DailyLimitService } from 'src/approved-messages/daily-limit.service';
import { isAdvertising, mayUse, stateOf } from 'src/approved-messages/state';
import { cleanValues, filledIn } from 'src/approved-messages/text';
import { isInUnitedStates } from 'src/approved-messages/united-states';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { ConversationsService, type ConversationRow } from 'src/conversations/conversations.service';
import { needsPermission } from 'src/conversations/contact-permission';
import { isHidden } from 'src/conversations/hidden-number';
import { unanswered } from 'src/conversations/unanswered';
import { PrismaService } from 'src/prisma/prisma.service';

const DAY = 24 * 60 * 60_000;
/** Meta gives no figure for one blank. */
const LONGEST_VALUE = 200;

/** What a person agreed to send. */
export interface AskedToSend {
  approvedMessageId: string;
  values: Record<string, unknown>;
  text: string;
  isAdvertising: boolean;
}

/** Who gets it. */
interface Recipient {
  organizationId: string;
  /** Null when nobody here knows them. */
  contactId: string | null;
  contact: { waId: string };
  customerUserId: string | null;
  hasWritten: boolean;
  canAskNumber: boolean;
}

/** What may be sent, right now. */
export interface ApprovedToSend {
  message: ApprovedMessage;
  values: Record<string, string>;
  category: ApprovedCategory;
}

const refused = (code: 'APPROVED_CHANGED' | 'CUSTOMER_WROTE' | 'DAILY_LIMIT', message: string) =>
  new ConflictException({ statusCode: 409, error: 'Conflict', code, message });

/** Which approved messages a customer can get, and whether one may go out now. Nothing here sends. */
@Injectable()
export class ApprovedSendingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly sync: ApprovedSyncService,
    private readonly limit: DailyLimitService,
    private readonly approved: ApprovedMessagesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** What the reply box offers when the 24 hours are over. */
  async forChat(user: AuthenticatedUser, chatId: string): Promise<ApprovedForChatDto> {
    const conv = await this.conversations.loadCurrent(user, chatId);
    const { organizationId } = conv;
    const number = await this.prisma.whatsAppNumber.findUniqueOrThrow({ where: { id: conv.whatsappNumberId } });
    const { wabaId } = number;
    if (!this.sync.isOn || number.provider !== WhatsAppProvider.META || !wabaId) {
      return { messages: [], waiting: [], undecided: 0, hasAny: false, limitReached: false, sentAt: null, sentId: null, isKnown: true, needsPermission: false };
    }
    const [isKnown, all, limitReached, isTooSoon, sent, last, isFirst] = await Promise.all([
      this.approved.isKnownTo(user),
      this.prisma.approvedMessage.findMany({ where: { organizationId, wabaId }, orderBy: { name: 'asc' } }),
      this.limit.isReached({ organizationId, wabaId }, conv.contactId),
      this.hadTooMuch(conv),
      unanswered(this.prisma, conv),
      this.prisma.message.findFirst({
        where: { conversationId: conv.id, direction: { not: MessageDirection.INBOUND }, isAutomatic: false },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      }),
      needsPermission(this.prisma, conv),
    ]);
    const now = new Date();
    const to = this.recipientOf(conv);
    return {
      messages: all
        .filter((m) => mayUse(stateOf(m, now)) && this.fits(m, to))
        .map((m) => {
          const isAd = isAdvertising(m, now);
          return {
            id: m.id, name: m.name, text: m.text, examples: m.examples as Record<string, string>, purpose: m.purpose,
            isAdvertising: isAd,
            turns: !isAd && m.comingCategory === ApprovedCategory.MARKETING,
            changesAt: isAd ? null : m.comingAt,
            block: !isAd ? null : isInUnitedStates(conv.contact, conv.customerUserId) ? 'US' : isTooSoon ? 'TOO_SOON' : null,
          };
        }),
      waiting: all.filter((m) => ['sending', 'waiting'].includes(stateOf(m, now))).map((m) => m.name),
      undecided: all.filter((m) => stateOf(m, now) === 'decide').length,
      hasAny: all.length > 0,
      limitReached,
      isKnown,
      sentAt: sent && sent.id === last?.id ? sent.createdAt : null,
      sentId: sent?.id ?? null,
      needsPermission: isFirst,
    };
  }

  /**
   * Whether this may go out now. What the person saw can be out of date, so everything is read again, and they
   * pay only for what they agreed to. An event of Meta can still be missing: it refuses most of what it does not take,
   * but can charge for advertising where we expected none. It names what it charged for with the delivery, and then the
   * messages are read again (see chargedAsAd in webhooks.processor.ts).
   */
  check(conv: ConversationRow, number: WhatsAppNumber, asked: AskedToSend): Promise<ApprovedToSend> {
    return this.checkFor(this.recipientOf(conv), number, asked, this.conversations.toDto(conv).canReply);
  }

  /** The same for somebody who has no chat on this number. */
  checkFirst(to: Pick<Recipient, 'contactId' | 'contact' | 'customerUserId'>, number: WhatsAppNumber, asked: AskedToSend): Promise<ApprovedToSend> {
    return this.checkFor({ ...to, organizationId: number.organizationId, hasWritten: false, canAskNumber: false }, number, asked, false);
  }

  private async checkFor(to: Recipient, number: WhatsAppNumber, asked: AskedToSend, canReply: boolean): Promise<ApprovedToSend> {
    const { organizationId } = to;
    const { wabaId } = number;
    if (!this.sync.isOn) throw new NotFoundException();
    if (number.provider !== WhatsAppProvider.META || !wabaId) {
      throw new ConflictException(`${number.displayName} cannot send approved messages, so nothing was sent.`);
    }
    if (canReply) {
      throw refused('CUSTOMER_WROTE', 'Nothing was sent, because this customer has just written. You can answer in your own words.');
    }
    const message = await this.prisma.approvedMessage.findFirst({ where: { id: asked.approvedMessageId, organizationId, wabaId } });
    const now = new Date();
    if (!message || !mayUse(stateOf(message, now)) || !this.fits(message, to)) {
      throw refused('APPROVED_CHANGED', 'Nothing was sent, because this message cannot be used here any more. Choose another one.');
    }
    const isAd = isAdvertising(message, now);
    if (isAd !== asked.isAdvertising) {
      throw refused('APPROVED_CHANGED', isAd
        ? 'Nothing was sent, because this message now costs more, as advertising. Look at it again.'
        : 'Nothing was sent, because this message has changed. It no longer counts as advertising. Look at it again.');
    }
    const values = cleanValues(message.text, asked.values);
    for (const [blank, value] of Object.entries(values)) {
      if (!value) throw new ConflictException(`Nothing was sent. Fill in “${blank}” first.`);
      if (value.length > LONGEST_VALUE) throw new ConflictException(`Nothing was sent. Use ${LONGEST_VALUE} characters at most for “${blank}”.`);
    }
    if (filledIn(message.text, values) !== asked.text) {
      throw refused('APPROVED_CHANGED', 'Nothing was sent, because the words of this message have changed. Look at it again.');
    }
    if (isAd && isInUnitedStates(to.contact, to.customerUserId)) {
      throw new ConflictException('Nothing was sent. WhatsApp delivers no advertising to numbers in the United States.');
    }
    if (isAd && (await this.hadTooMuch(to))) {
      throw new ConflictException('Nothing was sent. WhatsApp held back advertising to this customer in the last 24 hours, so wait until that is over.');
    }
    if (await this.limit.isReached({ organizationId, wabaId }, to.contactId ?? '')) {
      throw refused('DAILY_LIMIT', 'Nothing was sent, because WhatsApp’s limit for today is reached. You can still answer anyone who wrote in the last 24 hours.');
    }
    return { message, values, category: isAd ? ApprovedCategory.MARKETING : ApprovedCategory.UTILITY };
  }

  /** WhatsApp's id of a customer who hides their number. It is good for all numbers of the Meta business that knows it. */
  async idFor({ organizationId, wabaId }: WhatsAppNumber, contactId: string): Promise<string | null> {
    if (!wabaId) return null;
    const mine = await this.prisma.approvedAccount.findUnique({ where: { organizationId_wabaId: { organizationId, wabaId } } });
    const same = mine?.businessId
      ? await this.prisma.approvedAccount.findMany({ where: { organizationId, businessId: mine.businessId }, select: { wabaId: true } })
      : [];
    const wabaIds = [wabaId, ...same.map((a) => a.wabaId)];
    const chat = await this.prisma.conversation.findFirst({
      where: { organizationId, contactId, customerUserId: { not: null }, whatsappNumber: { wabaId: { in: wabaIds } } },
      orderBy: { updatedAt: 'desc' },
    });
    return chat?.customerUserId ?? null;
  }

  /** The first messages are only for people who never wrote, and asking for a number only for those who hide theirs. */
  private fits({ purpose }: ApprovedMessage, to: Recipient): boolean {
    if (purpose === ApprovedPurpose.FIRST_MESSAGE || purpose === ApprovedPurpose.ASKED_US) return !to.hasWritten;
    return purpose !== ApprovedPurpose.ASK_NUMBER || to.canAskNumber;
  }

  private recipientOf(conv: ConversationRow): Recipient {
    const { organizationId, contactId, contact, customerUserId } = conv;
    const { hidden } = this.conversations.toDto(conv).contact;
    const canAskNumber = isHidden(contact) && !conv.numberAskedAt && !hidden?.waits && this.config.get('HIDDEN_NUMBERS_ENABLED', { infer: true });
    return { organizationId, contactId, contact, customerUserId, hasWritten: !!conv.customerWroteAt, canAskNumber };
  }

  /** WhatsApp held back advertising to this person. It asks to wait a day, whichever number or message it is. */
  private async hadTooMuch({ organizationId, contactId }: Pick<Recipient, 'organizationId' | 'contactId'>): Promise<boolean> {
    if (!contactId) return false;
    const since = new Date(Date.now() - DAY);
    const where = { organizationId, adRefusedAt: { gt: since }, conversation: { contactId } };
    return !!(await this.prisma.message.findFirst({ where, select: { id: true } }));
  }
}
