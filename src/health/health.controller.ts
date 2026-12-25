import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Logger, ServiceUnavailableException, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Queue } from 'bullmq';
import { Public } from 'src/common/decorators/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES } from 'src/queues/queue.constants';

const TIMEOUT_MS = 2000;

/** Tells the deploy and outside monitoring whether this server can work. Says no more, as it is public. */
@ApiExcludeController()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.WEBHOOK) private readonly queue: Queue,
  ) {}

  @Public()
  @Get()
  async check(): Promise<{ status: 'ok' }> {
    const results = await Promise.all([
      this.answers('PostgreSQL', () => this.prisma.$queryRaw`SELECT 1`),
      this.answers('Redis', async () => (await this.queue.client).info()),
    ]);
    if (results.includes(false)) throw new ServiceUnavailableException();
    return { status: 'ok' };
  }

  private async answers(name: string, ask: () => PromiseLike<unknown>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      });
      await Promise.race([ask(), timeout]);
      return true;
    } catch (err) {
      this.logger.error(`${name}: ${(err as Error).message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
