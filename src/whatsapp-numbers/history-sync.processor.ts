import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { WhatsAppHistoryBackfillStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES, type HistorySyncJobData } from 'src/queues/queue.constants';
import { HistorySyncService } from './history-sync.service';

/**
 * Chapter 9 BullMQ worker. One job = one WhatsAppNumber. Concurrency is read from env
 * (HISTORY_SYNC_CONCURRENCY) and defaults to 3 — meaning up to 3 numbers backfill in parallel
 * org-wide. Per-number concurrency is implicitly 1 because the queue job id is keyed on the
 * numberId (see WebhookProcessor.handleSessionLifecycle and HistorySyncService.rearm).
 *
 * Boot-time reconciler: any row left in RUNNING from a previous process (crash, restart, OOM) is
 * marked FAILED so the UI shows the re-arm button rather than a permanently-pending bar.
 */
@Processor(QUEUE_NAMES.HISTORY_SYNC)
export class HistorySyncProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(HistorySyncProcessor.name);

  constructor(
    private readonly service: HistorySyncService,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly config: ConfigService<Env, true>,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    // Reconcile any stale RUNNING rows (Chapter 9 edge case 8).
    const stuck = await this.prisma.whatsAppNumber.findMany({
      where: { historyBackfillStatus: WhatsAppHistoryBackfillStatus.RUNNING },
      select: { id: true, organizationId: true },
    });
    if (stuck.length === 0) return;
    this.logger.warn(`Reconciling ${stuck.length} RUNNING history-sync rows left from previous boot`);
    await this.prisma.whatsAppNumber.updateMany({
      where: { historyBackfillStatus: WhatsAppHistoryBackfillStatus.RUNNING },
      data: {
        historyBackfillStatus: WhatsAppHistoryBackfillStatus.FAILED,
        historyBackfillError: 'worker restart',
        historyBackfillCompletedAt: new Date(),
        historyBackfillCancelRequested: false,
      },
    });
    for (const row of stuck) {
      this.realtime.emitWhatsAppNumberUpdated(row.organizationId, {
        numberId: row.id,
        historyBackfillStatus: 'FAILED',
      });
    }
  }

  async process(job: Job<HistorySyncJobData>): Promise<void> {
    this.logger.log(
      `history-sync: picked up ${job.data.numberId} (trigger=${job.data.trigger}, job=${job.id})`,
    );
    await this.service.runBackfill(job.data);
  }
}
