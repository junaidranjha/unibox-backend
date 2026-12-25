import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { addSoon } from 'src/queues/add-soon';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { MediaStorageService } from './media-storage.service';

const HOUR = 60 * 60_000;
/** Longer than any download or history import that was running when the chat was deleted. */
const KEEP_MS = 24 * HOUR;

/**
 * Deletes the files of deleted chats. Which chats is written to the database in the same transaction
 * as their delete, so it happens even after a crash. Never look for "files without a chat" instead:
 * with a wrong or empty database that would be every file.
 */
@Injectable()
export class FileCleanupService implements OnApplicationBootstrap {
  private readonly logger = new Logger(FileCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MediaStorageService,
    @InjectQueue(QUEUE_NAMES.CLEANUP) private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler('hourly', { every: HOUR }, { name: 'files' });
  }

  /** Call before deleting the chats, in the same transaction. `where` is a condition on "Conversation". */
  async markChats(tx: Prisma.TransactionClient, where: Prisma.Sql): Promise<void> {
    await tx.$executeRaw`INSERT INTO "FileCleanup" ("conversationId")
      SELECT "id" FROM "Conversation" WHERE ${where} ON CONFLICT DO NOTHING`;
  }

  /** Call after the transaction. The chats are gone by then, so a failure here only means "later". */
  async start(): Promise<void> {
    try {
      await addSoon(this.queue, 'files', {});
    } catch (err) {
      this.logger.error(`Files are deleted within the hour instead: ${(err as Error).message}`);
    }
  }

  /** Runs in the queue. */
  async run(): Promise<void> {
    const chats = await this.prisma.fileCleanup.findMany();
    if (!chats.length) return;
    const deleted = await this.storage.removeOfConversations(chats.map((c) => c.conversationId));
    await this.prisma.fileCleanup.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - KEEP_MS) } },
    });
    if (deleted) this.logger.log(`Deleted ${deleted} file(s) of deleted chats`);
  }
}
