import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaUrlService } from './media-url.service';

@Module({
  providers: [MediaUrlService],
  controllers: [MediaController],
  exports: [MediaUrlService],
})
export class MediaModule {}
