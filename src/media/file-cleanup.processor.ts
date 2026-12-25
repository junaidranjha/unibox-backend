import { Processor, WorkerHost } from '@nestjs/bullmq';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { FileCleanupService } from './file-cleanup.service';

@Processor(QUEUE_NAMES.CLEANUP)
export class FileCleanupProcessor extends WorkerHost {
  constructor(private readonly files: FileCleanupService) {
    super();
  }

  async process(): Promise<void> {
    await this.files.run();
  }
}
