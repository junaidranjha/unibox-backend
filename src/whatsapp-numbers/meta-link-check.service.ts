import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { WhatsAppProvider } from '@prisma/client';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaService } from 'src/prisma/prisma.service';
import { MetaLimitedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';

const MINUTE = 60_000;
const START_AFTER_MS = MINUTE;
const AGAIN_AFTER_MS = 60 * MINUTE;
/** Meta limits how much we may ask. */
const PAUSE_MS = 2000;

/**
 * Numbers added with Meta details used to count as connected without anybody asking Meta to send us their
 * messages. This looks at each of them once, slowly, after the server has started. Those that get nothing
 * then say "Not connected" and offer "Reconnect". What Meta answered is saved in `metaLink`, so later
 * starts, and a second server, find nothing left to do.
 */
@Injectable()
export class MetaLinkCheckService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MetaLinkCheckService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbers: WhatsAppNumbersService,
  ) {}

  onApplicationBootstrap(): void {
    this.startIn(START_AFTER_MS);
  }

  onModuleDestroy(): void {
    clearTimeout(this.timer);
  }

  private startIn(ms: number): void {
    this.timer = setTimeout(() => void this.run().then((done) => done || this.startIn(AGAIN_AFTER_MS)), ms);
  }

  /** Returns false when some numbers are left, because Meta or our database did not answer. */
  async run(pauseMs = PAUSE_MS): Promise<boolean> {
    try {
      const unchecked = await this.prisma.whatsAppNumber.findMany({
        where: { provider: WhatsAppProvider.META, onPhoneApp: false, isConnected: true, metaLink: null },
        orderBy: { createdAt: 'asc' },
      });
      let isDone = true;
      for (const [i, number] of unchecked.entries()) {
        if (i > 0) await sleep(pauseMs);
        try {
          await this.numbers.checkMetaLink(number);
        } catch (err) {
          if (err instanceof MetaLimitedError) throw err;
          if (err instanceof ServiceUnavailableException) isDone = false; // perhaps only for this account
          this.logger.error(`Number ${number.id} not checked: ${(err as Error).message}`);
        }
      }
      return isDone;
    } catch (err) {
      this.logger.warn(`Numbers added with Meta details not all checked yet: ${(err as Error).message}`);
      return false;
    }
  }
}
