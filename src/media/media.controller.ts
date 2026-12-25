import {
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { basename, extname, resolve } from 'node:path';
import { Public } from 'src/common/decorators/public.decorator';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import { MediaUrlService, STORED_MEDIA_PREFIX } from './media-url.service';

/**
 * Types a browser may render inline, by stored extension. Senders choose the extension, so
 * anything not listed (HTML and SVG can run scripts) is sent as a download.
 */
const INLINE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.3gpp': 'video/3gpp',
  '.quicktime': 'video/quicktime',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
  '.wav': 'audio/wav',
  '.x-wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.x-m4a': 'audio/mp4',
};

@ApiTags('media')
@Controller('media')
export class MediaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaUrls: MediaUrlService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Public because img and video tags cannot send headers; the signature is the authorization. */
  @Public()
  @Get(':messageId')
  async serve(
    @Param('messageId') messageId: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // The exception filter logs req.url on a server error; keep the signature out of it.
    req.url = req.path;

    const maxAge = this.mediaUrls.verify(messageId, exp, sig);
    if (maxAge === null) throw new ForbiddenException('Invalid or expired media link');

    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { mediaUrl: true },
    });
    const filename = storedFilename(message?.mediaUrl);
    if (!filename) throw new NotFoundException();

    const inlineType = INLINE_TYPES[extname(filename).toLowerCase()];
    await this.sendFile(res, filename, {
      'Content-Type': inlineType ?? 'application/octet-stream',
      'Content-Disposition': inlineType
        ? 'inline'
        : `attachment; filename="${filename.replace(/[^\w.+-]/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': `private, max-age=${maxAge}`,
    });
  }

  /** Express handles Range and conditional requests. Headers are set only once the file is found. */
  private sendFile(
    res: Response,
    filename: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const root = resolve(this.config.get('MEDIA_STORAGE_DIR', { infer: true }));
    return new Promise((done, fail) => {
      res.sendFile(filename, { root, headers }, (err?: Error & { status?: number }) => {
        // After headers are sent the only failure left is a broken transfer, often a closed tab.
        if (!err || res.headersSent || res.destroyed) return done();
        for (const name of Object.keys(headers)) res.removeHeader(name);
        if (err.status === HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE) {
          return fail(new HttpException('Range not satisfiable', err.status));
        }
        fail(err.status && err.status < 500 ? new NotFoundException() : err);
      });
    });
  }
}

/** Filename of a stored media value, or null unless it names a file directly in the media dir. */
function storedFilename(mediaUrl: string | null | undefined): string | null {
  if (!mediaUrl?.startsWith(STORED_MEDIA_PREFIX)) return null;
  const name = mediaUrl.slice(STORED_MEDIA_PREFIX.length);
  if (!name || name.startsWith('.') || /[\\\0]/.test(name) || basename(name) !== name) return null;
  return name;
}
