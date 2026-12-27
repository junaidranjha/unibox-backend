import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { STORED_MEDIA_PREFIX } from './media-url.service';
import { addSoon } from 'src/queues/add-soon';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { MediaStorageService } from './media-storage.service';

const HOUR = 60 * 60_000;
/** Longer than any download or history import that was running when the chat was deleted. */
const KEEP_MS = 24 * HOUR;
/** Longer than Meta goes on sending an event again. */
const KEEP_IDS_MS = 30 * 24 * HOUR;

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

  /**
   * Call before deleting the chats, in the same transaction. `where` is a condition on "Conversation". Files that
   * came to a chat before it was joined to this one are added by the database (trigger "clean_joined_files").
   */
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

  /** Old user ids that lead to no chat: of customers we never had, or whose chat is deleted. */
  private async forgetIds(): Promise<void> {
    await this.prisma.$executeRaw`
      WITH RECURSIVE used AS (
        SELECT i."organizationId", i."userId" AS id FROM "CustomerIdChange" i
          JOIN "Conversation" c ON c."organizationId" = i."organizationId" AND c."customerUserId" = i."userId"
        UNION
        SELECT i."organizationId", i."previousUserId" FROM "CustomerIdChange" i JOIN used u ON u."organizationId" = i."organizationId" AND u.id = i."userId"
      )
      DELETE FROM "CustomerIdChange" i WHERE i."createdAt" < ${new Date(Date.now() - KEEP_IDS_MS)}
        AND NOT EXISTS (SELECT FROM used u WHERE u."organizationId" = i."organizationId" AND u.id = i."userId")`;
  }

  /** Runs in the queue. */
  async run(): Promise<void> {
    await this.forgetIds();
    const chats = await this.prisma.fileCleanup.findMany();
    if (!chats.length) return;
    // Mostly chats. A single file has its own name, which starts with the chat (see mergeCopies).
    const [files, ids] = [chats.filter((c) => c.conversationId.includes('_')), chats.filter((c) => !c.conversationId.includes('_'))];
    for (const f of files) await this.storage.remove(`${STORED_MEDIA_PREFIX}${f.conversationId}`);
    const deleted = files.length + (await this.storage.removeOfConversations(ids.map((c) => c.conversationId)));
    await this.prisma.fileCleanup.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - KEEP_MS) } },
    });
    if (deleted) this.logger.log(`Deleted ${deleted} file(s) of deleted chats`);
  }
}
