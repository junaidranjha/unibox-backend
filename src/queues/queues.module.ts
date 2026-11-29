import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES } from './queue.constants';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: {
          host: config.get('REDIS_HOST', { infer: true }),
          port: config.get('REDIS_PORT', { infer: true }),
          password: config.get('REDIS_PASSWORD', { infer: true }) || undefined,
        },
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 500,
          removeOnFail: 1000,
        },
      }),
    }),
    // HISTORY_SYNC is a long-running job (minutes for a large account) with its own worker that
    // carries cooperative cancellation; it must not inherit WEBHOOK's 5-retry policy, so it is
    // registered with a single attempt and no automatic backoff. Operators re-arm via the
    // POST /whatsapp-numbers/:id/history-sync controller route instead.
    BullModule.registerQueue(
      { name: QUEUE_NAMES.WEBHOOK },
      { name: QUEUE_NAMES.OUTBOUND },
      {
        name: QUEUE_NAMES.HISTORY_SYNC,
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 500,
        },
      },
    ),
  ],
  exports: [BullModule],
})
export class QueuesModule {}
