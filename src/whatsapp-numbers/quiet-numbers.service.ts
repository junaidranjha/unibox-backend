import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { WhatsAppNumber } from '@prisma/client';
import { isDayOff } from 'src/number-hours/working-hours';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { MAY_MISS } from './number-outages';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEK = 7 * 24 * HOUR;
const SWEEP_EVERY_MS = 10 * MINUTE;
const SILENT_FOR_MS = HOUR;
const WEEKS = 4;
/** So many different customers wrote in the same hours of each week. Fewer can be a coincidence. */
const USUAL_CUSTOMERS = 7;

/**
 * Notices when nothing arrives on a number at a time when customers usually write. The connection can look
 * fine while messages get lost, so people are asked to check it. It is only a suspicion.
 */
@Injectable()
export class QuietNumbersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(QuietNumbersService.name);
  private timer?: NodeJS.Timeout;
  private isSweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Not at once: what came while the server was down is handled first. */
  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async sweep(now = new Date()): Promise<void> {
    if (this.isSweeping) return;
    this.isSweeping = true;
    try {
      const silent = await this.prisma.whatsAppNumber.findMany({
        where: {
          isActive: true,
          isConnected: true,
          outages: { none: { endedAt: null } },
          lastInboundAt: { lte: new Date(now.getTime() - SILENT_FOR_MS) },
          OR: [
            { quietSince: { not: null } },
            { lastInboundAt: { gt: new Date(now.getTime() - WEEKS * WEEK) } },
          ],
        },
      });
      for (const number of silent) await this.check(number, now);
    } catch (err) {
      this.logger.error(`Quiet numbers not checked: ${(err as Error).message}`);
    } finally {
      this.isSweeping = false;
    }
  }

  private async check(number: WhatsAppNumber, now: Date): Promise<void> {
    const { id, organizationId, lastInboundAt } = number;
    // Only a message ends it. Later the weeks to compare with would hold this silence too.
    if (number.quietSince?.getTime() === lastInboundAt!.getTime()) return;
    // On a holiday nobody expects customers.
    const hours = await this.prisma.numberHours.findUnique({ where: { whatsappNumberId: id } });
    if (hours?.isOn && isDayOff(hours, now)) return;
    const since = await this.receivingSince(number);
    const isQuiet = now.getTime() - since.getTime() >= SILENT_FOR_MS && (await this.isUnusual(id, since, now));
    const quietSince = isQuiet ? lastInboundAt : null;
    if (quietSince?.getTime() === number.quietSince?.getTime()) return;
    const { count } = await this.prisma.whatsAppNumber.updateMany({
      // A message can arrive, or the link end, while we count.
      where: { id, lastInboundAt, isConnected: true, outages: { none: { endedAt: null } } },
      data: { quietSince },
    });
    if (count > 0) this.realtime.emitNumberUpdated(organizationId, id);
  }

  /** The last message, or when its link worked again after that. We know why nothing came while it did not. */
  private async receivingSince({ id, lastInboundAt, linkChangedAt }: WhatsAppNumber): Promise<Date> {
    const { _max } = await this.prisma.numberOutage.aggregate({
      where: { whatsappNumberId: id, ...MAY_MISS },
      _max: { endedAt: true },
    });
    return new Date(Math.max(...[lastInboundAt, linkChangedAt, _max.endedAt].map(Number)));
  }

  /**
   * Whether enough customers wrote in the same hours of every one of the last weeks. We do not know the time
   * zone, and clocks may have changed since, so an hour earlier and later must have been as busy.
   */
  private async isUnusual(id: string, since: Date, now: Date): Promise<boolean> {
    const from = Math.max(since.getTime(), now.getTime() - WEEK);
    for (let week = 1; week <= WEEKS; week++) {
      for (const shift of [0, -HOUR, HOUR]) {
        const back = shift - week * WEEK;
        const wrote = await this.countCustomers(id, new Date(from + back), new Date(now.getTime() + back));
        if (wrote < USUAL_CUSTOMERS) return false;
      }
    }
    return true;
  }

  /** How many chats a customer wrote in, up to the number that matters. */
  private async countCustomers(id: string, from: Date, to: Date): Promise<number> {
    // Looks up each chat's messages by themselves. A plain EXISTS makes PostgreSQL read the messages of all
    // workspaces: seconds instead of milliseconds for a number with a million messages.
    const [{ count }] = await this.prisma.$queryRaw<[{ count: number }]>`
      SELECT count(*)::int AS "count" FROM (
        SELECT 1 FROM "Conversation" c
        CROSS JOIN LATERAL (
          SELECT 1 FROM "Message" m
          WHERE m."conversationId" = c."id" AND m."createdAt" > ${from} AND m."createdAt" <= ${to}
            AND m."direction" = 'INBOUND'
          LIMIT 1
        ) m
        WHERE c."whatsappNumberId" = ${id} AND c."lastMessageAt" > ${from}
        LIMIT ${USUAL_CUSTOMERS}
      ) found`;
    return count;
  }
}
