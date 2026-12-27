import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MessageDirection, MessageStatus, MessageType, WhatsAppProvider, type Message, type NumberHours, type WhatsAppNumber } from '@prisma/client';
import type { Env } from 'src/config/env.schema';
import { cameLate, expectsReply } from 'src/conversations/message-label';
import { MessagesService } from 'src/messages/messages.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { AWAY, WELCOME } from './automatic';
import { closedSince, firstAnswer, localTime, OPENING_TIME, openingText } from './working-hours';

const MINUTE = 60_000;
/** A colleague who wrote this recently is still in the conversation. */
const TALKING_MS = 60 * MINUTE;

/**
 * What a number says by itself: a welcome, once, to whoever writes for the first time, and once each time it is
 * closed that it is. Only official numbers without a phone app: a phone sends its own, and on numbers linked
 * with a QR code it raises the risk that WhatsApp blocks them. Nothing here ends the waiting of a customer.
 */
@Injectable()
export class AutoMessagesService {
  private readonly logger = new Logger(AutoMessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** A live message has been stored. Never throws, and does not wait for WhatsApp. */
  async customerWrote(number: WhatsAppNumber, message: Message, now = new Date()): Promise<void> {
    try {
      if (!this.config.get('AUTO_MESSAGES_ENABLED', { infer: true })) return;
      if (number.provider === WhatsAppProvider.UNOFFICIAL || number.onPhoneApp || !number.isActive || !number.isConnected) return;
      if (message.importedAt || cameLate(message.createdAt, now)) return;
      if (!expectsReply(message.type, message.metadata)) return;
      const hours = await this.prisma.numberHours.findUnique({ where: { whatsappNumberId: number.id } });
      const due = hours && (await this.due(hours, message, now));
      if (due) await this.messages.sendAutomatic(number, message.conversationId, due);
    } catch (err) {
      this.logger.error(`Automatic message not sent: ${(err as Error).message}`);
    }
  }

  private async due(hours: NumberHours, message: Message, now: Date): Promise<{ text: string; clientId: string } | null> {
    const answer = firstAnswer(hours, now);
    if (answer === 'AWAY') return this.away(hours, message, now);
    if (!answer) return null;
    const { id, conversationId, createdAt } = message;
    const earlier = await this.prisma.message.findFirst({
      // WhatsApp gives whole seconds. Two first messages of one second must not each take the other for older;
      // the fixed id still lets only one welcome out.
      where: {
        conversationId,
        id: { not: id },
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, direction: MessageDirection.OUTBOUND }],
      },
      select: { id: true },
    });
    return earlier ? null : { text: hours.welcomeText, clientId: WELCOME };
  }

  private async away(hours: NumberHours, { conversationId }: Message, now: Date): Promise<{ text: string; clientId: string } | null> {
    const closed = closedSince(hours, now);
    const newest = { orderBy: { createdAt: 'desc' }, select: { createdAt: true } } as const;
    // Not only by its id: somebody may have changed the hours since.
    const said = await this.prisma.message.findFirst({ where: { conversationId, clientId: { startsWith: AWAY } }, ...newest });
    const isSince = (at: Date): boolean => !closed || localTime(hours, at) >= closed;
    if (said && isSince(said.createdAt)) return null;
    const answer = await this.prisma.message.findFirst({
      where: {
        conversationId,
        direction: MessageDirection.OUTBOUND,
        type: { not: MessageType.SYSTEM },
        isAutomatic: false,
        status: { not: MessageStatus.FAILED },
      },
      ...newest,
    });
    if (answer && ((closed && isSince(answer.createdAt)) || now.getTime() - answer.createdAt.getTime() < TALKING_MS)) return null;
    return { text: hours.awayText.replaceAll(OPENING_TIME, openingText(hours, now)), clientId: `${AWAY}${closed ?? 'always'}` };
  }
}
