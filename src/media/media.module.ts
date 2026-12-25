import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaStorageService } from './media-storage.service';
import { MediaUrlService } from './media-url.service';

@Module({
  providers: [MediaUrlService, MediaStorageService],
  controllers: [MediaController],
  exports: [MediaUrlService, MediaStorageService],
})
export class MediaModule {}
