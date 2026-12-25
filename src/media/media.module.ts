import { Module } from '@nestjs/common';
import { QueuesModule } from 'src/queues/queues.module';
import { FileCleanupProcessor } from './file-cleanup.processor';
import { FileCleanupService } from './file-cleanup.service';
import { MediaController } from './media.controller';
import { MediaStorageService } from './media-storage.service';
import { MediaUrlService } from './media-url.service';

@Module({
  imports: [QueuesModule],
  providers: [MediaUrlService, MediaStorageService, FileCleanupService, FileCleanupProcessor],
  controllers: [MediaController],
  exports: [MediaUrlService, MediaStorageService, FileCleanupService],
})
export class MediaModule {}
