import { Injectable } from '@nestjs/common';
import { Prisma, type ApprovedAccount } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ApprovedSyncService, type AccountKey } from './approved-sync.service';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const UNLIMITED = -1;

/**
 * How many people a business may write to first. Meta counts everybody it wrote to outside the 24 hours, within any
 * 24 hours and with all numbers of one Meta business. We only know those we sent, so our count is the least it can
 * be, and Meta has the last word.
 */
@Injectable()
export class DailyLimitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: ApprovedSyncService,
  ) {}

  /** Null when there is no limit, or Meta did not say. */
  async of(account: ApprovedAccount): Promise<{ perDay: number; used: number } | null> {
    const { dailyLimit: perDay } = account;
    return perDay === null || perDay === UNLIMITED ? null : { perDay, used: (await this.count(account)).used };
  }

  /** Whether this person would be one too many. Somebody already written to today is no more than before. */
  async isReached(key: AccountKey, contactId: string): Promise<boolean> {
    const load = () => this.prisma.approvedAccount.findUnique({ where: { organizationId_wabaId: { organizationId: key.organizationId, wabaId: key.wabaId } } });
    const isOver = async (account: ApprovedAccount | null): Promise<boolean> => {
      if (!account || account.dailyLimit === null || account.dailyLimit === UNLIMITED) return false;
      const { used, knows } = await this.count(account, contactId);
      return !knows && used >= account.dailyLimit;
    };
    const account = await load();
    if (!(await isOver(account))) return false;
    // Meta raises the limit by itself, and its event about that can get lost.
    if (account!.limitReadAt && Date.now() - account!.limitReadAt.getTime() < HOUR) return true;
    await this.sync.readLimit(key);
    return isOver(await load());
  }

  private async count({ organizationId, wabaId, businessId }: ApprovedAccount, contactId = ''): Promise<{ used: number; knows: boolean }> {
    const accounts = businessId
      ? await this.prisma.approvedAccount.findMany({ where: { organizationId, businessId }, select: { wabaId: true } })
      : [{ wabaId }];
    const [row] = await this.prisma.$queryRaw<{ used: number; knows: boolean | null }[]>`
      SELECT count(DISTINCT c."contactId")::int AS "used", bool_or(c."contactId" = ${contactId}) AS "knows"
      FROM "Message" m
      JOIN "Conversation" c ON c."id" = m."conversationId"
      JOIN "WhatsAppNumber" n ON n."id" = c."whatsappNumberId"
      WHERE m."organizationId" = ${organizationId} AND m."approvedMessageId" IS NOT NULL
        AND m."createdAt" > ${new Date(Date.now() - DAY)} AND m."status" IN ('SENT', 'DELIVERED', 'READ')
        AND n."wabaId" IN (${Prisma.join(accounts.map((a) => a.wabaId))})`;
    return { used: row?.used ?? 0, knows: !!row?.knows };
  }
}
