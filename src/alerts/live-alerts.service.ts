import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { MessageDirection, type Message, type NumberAlert, type Prisma } from '@prisma/client';
import { shownContact } from 'src/conversations/hidden-number';
import { cameLate, expectsReply, previewOf } from 'src/conversations/message-label';
import type { NoteDto } from 'src/conversations/dto/conversation.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { LiveAlertDto } from './dto/live-alert.dto';
import { ALERT_DEFAULTS, isQuiet } from './quiet-hours';
import { isToldAbout } from './told';

const MINUTE = 60_000;

const PERSON = { id: true, organizationId: true, userId: true, role: true, timeZone: true, popupText: true } satisfies Prisma.MembershipSelect;
const CHAT = {
  whatsappNumberId: true,
  phoneBookName: true,
  contactId: true,
  customerUserId: true,
  numberAskedAt: true,
  contact: { select: { id: true, waId: true, name: true, profileName: true, username: true } },
  assignment: { select: { userId: true } },
  whatsappNumber: { select: { isActive: true, hours: true, assignments: { select: { userId: true } } } },
} satisfies Prisma.ConversationSelect;
type Chat = Prisma.ConversationGetPayload<{ select: typeof CHAT }>;
type Person = Prisma.MembershipGetPayload<{ select: typeof PERSON }> & { alert: Pick<NumberAlert, 'sound' | 'popup' | 'quiet' | 'quietDays'> };

const whoHas = (chat: Chat) => ({
  assigneeId: chat.assignment?.userId ?? null,
  staff: chat.whatsappNumber.assignments.map((a) => a.userId),
});

/**
 * Sound and pop-ups, while the app is open in a tab. The server chooses for each person whether there is
 * one; the browser only makes it. In quiet hours nothing is sent. When they are over, one alert says how many
 * customers wrote and still wait. An alert that gets lost is not repeated: the chat is unread all the same.
 */
@Injectable()
export class LiveAlertsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LiveAlertsService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), MINUTE);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** After the chat was given to somebody, so that only they hear of it. Never throws. */
  async customerWrote(organizationId: string, message: Message): Promise<void> {
    if (!expectsReply(message.type, message.metadata)) return;
    await this.safely(async () => {
      const found = await this.find(organizationId, message.conversationId);
      if (!found?.chat.whatsappNumber.isActive) return;
      const { chat, people } = found;
      const told = people.filter((p) => isToldAbout(p, whoHas(chat)) && (p.alert.sound || p.alert.popup));
      const now = new Date();
      const isLate = cameLate(message.createdAt, now);
      const quiet = told.filter((p) => isQuiet(p.alert, p.timeZone, now, chat.whatsappNumber.hours));
      for (const person of isLate ? [] : told.filter((p) => !quiet.includes(p))) {
        this.tell(person, chat, message.conversationId, 'MESSAGE', previewOf(message.type, message.text, message.metadata));
      }
      if (quiet.length === 0) return;
      await this.prisma.numberAlert.updateMany({
        where: {
          whatsappNumberId: chat.whatsappNumberId,
          membershipId: { in: quiet.map((p) => p.id) },
          // One that reached us late is counted afterwards, but causes no alert by itself.
          OR: [{ heldSince: { gt: message.createdAt } }, ...(isLate ? [] : [{ heldSince: null }])],
        },
        data: { heldSince: message.createdAt },
      });
    });
  }

  /** A teammate named them in a note. They see the chat, that was checked before. Never throws. */
  async mentioned(organizationId: string, { conversationId, mentionedUserIds, authorName, text }: NoteDto): Promise<void> {
    if (mentionedUserIds.length === 0) return;
    await this.safely(async () => {
      const found = await this.find(organizationId, conversationId, mentionedUserIds);
      for (const person of found?.people ?? []) {
        if (isQuiet(person.alert, person.timeZone, new Date(), found!.chat.whatsappNumber.hours)) continue; // the chat keeps its mark
        this.tell(person, found!.chat, conversationId, 'MENTION', text, authorName);
      }
    });
  }

  /**
   * The time has come that somebody chose for a chat. `claim` is asked unless they have quiet hours now, also
   * when they want no sound and no pop-up: it says whether nobody else has told them.
   */
  async reminded(organizationId: string, conversationId: string, userId: string, claim: () => Promise<boolean>): Promise<void> {
    const found = await this.find(organizationId, conversationId, [userId]);
    const [person] = found?.people ?? [];
    if (!found || !person || isQuiet(person.alert, person.timeZone, new Date(), found.chat.whatsappNumber.hours)) return;
    if (await claim()) this.tell(person, found.chat, conversationId, 'REMINDER', null);
  }

  /** For whoever had quiet hours that are over now: one alert for all that came meanwhile. */
  async sweep(): Promise<void> {
    await this.safely(async () => {
      const held = await this.prisma.numberAlert.findMany({
        where: { heldSince: { not: null } },
        include: { membership: { select: PERSON }, whatsappNumber: { select: { hours: true } } },
      });
      const over = held.filter((a) => !isQuiet(a, a.membership.timeZone, new Date(), a.whatsappNumber.hours));
      for (const membershipId of new Set(over.map((a) => a.membershipId))) {
        await this.safely(() => this.quietIsOver(over.filter((a) => a.membershipId === membershipId)));
      }
    });
  }

  private async quietIsOver(alerts: Prisma.NumberAlertGetPayload<{ include: { membership: { select: typeof PERSON } } }>[]): Promise<void> {
    const { membership: person } = alerts[0];
    const claimed = [];
    for (const a of alerts) {
      const { membershipId, whatsappNumberId, heldSince } = a;
      const { count } = await this.prisma.numberAlert.updateMany({ where: { membershipId, whatsappNumberId, heldSince }, data: { heldSince: null } });
      if (count > 0 && (a.sound || a.popup)) claimed.push(a);
    }
    if (claimed.length === 0) return;
    const chats = await this.prisma.conversation.findMany({
      where: {
        organizationId: person.organizationId,
        waitingSince: { not: null },
        whatsappNumber: { isActive: true },
        OR: claimed.map(({ whatsappNumberId, heldSince }) => ({
          whatsappNumberId,
          messages: { some: { direction: MessageDirection.INBOUND, createdAt: { gte: heldSince! } } },
        })),
      },
      select: CHAT,
    });
    const own = chats.filter((c) => isToldAbout(person, whoHas(c)));
    const about = claimed.filter((a) => own.some((c) => c.whatsappNumberId === a.whatsappNumberId));
    if (about.length === 0) return;
    this.realtime.emitAlert(person.organizationId, person.userId, {
      kind: 'QUIET_OVER',
      sound: about.some((a) => a.sound),
      popup: about.some((a) => a.popup),
      whatsappNumberIds: about.map((a) => a.whatsappNumberId),
      conversationId: null,
      contact: null,
      byName: null,
      text: null,
      customers: new Set(own.map((c) => c.contactId)).size,
    });
  }

  private tell(person: Person, chat: Chat, conversationId: string, kind: LiveAlertDto['kind'], text: string | null, byName: string | null = null): void {
    const { sound, popup } = person.alert;
    if (!sound && !popup) return;
    const isShown = popup && person.popupText;
    this.realtime.emitAlert(person.organizationId, person.userId, {
      kind,
      sound,
      popup,
      whatsappNumberIds: [chat.whatsappNumberId],
      conversationId,
      // Whoever does not want them on the screen does not even get them for it.
      contact: isShown ? shownContact(chat, false) : null,
      byName: isShown ? byName : null,
      text: isShown ? text : null,
      customers: null,
    });
  }

  private async find(organizationId: string, conversationId: string, only?: string[]): Promise<{ chat: Chat; people: Person[] } | null> {
    const chat = await this.prisma.conversation.findFirst({ where: { id: conversationId, organizationId }, select: CHAT });
    if (!chat) return null;
    const members = await this.prisma.membership.findMany({
      where: { organizationId, userId: only && { in: only } },
      select: { ...PERSON, numberAlerts: { where: { whatsappNumberId: chat.whatsappNumberId } } },
    });
    return { chat, people: members.map(({ numberAlerts, ...m }) => ({ ...m, alert: numberAlerts[0] ?? ALERT_DEFAULTS })) };
  }

  /** The message is stored and shown already. Trouble with its alert must not make it look failed. */
  private async safely(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.error(`Alert in the browser lost: ${(err as Error).message}`);
    }
  }
}
