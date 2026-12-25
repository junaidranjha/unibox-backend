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
import { extname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Public } from 'src/common/decorators/public.decorator';
import type { Env } from 'src/config/env.schema';
import { PrismaService } from 'src/prisma/prisma.service';
import { MediaStorageService } from './media-storage.service';
import { MediaUrlService } from './media-url.service';
import type { S3Files } from './s3-files';
import { storedFilename } from './stored-filename';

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
  '.pdf': 'application/pdf',
};

@ApiTags('media')
@Controller('media')
export class MediaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaUrls: MediaUrlService,
    private readonly storage: MediaStorageService,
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
      select: { mediaUrl: true, fileName: true },
    });
    const filename = storedFilename(message?.mediaUrl);
    if (!filename) throw new NotFoundException();

    const inlineType = INLINE_TYPES[extname(filename).toLowerCase()];
    const headers = {
      'Content-Type': inlineType ?? 'application/octet-stream',
      'Content-Disposition': disposition(
        inlineType ? 'inline' : 'attachment',
        message?.fileName ?? filename,
      ),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': `private, max-age=${maxAge}`,
    };
    if (this.storage.s3) await this.sendFromS3(this.storage.s3, req, res, filename, headers);
    else await this.sendFile(res, filename, headers);
  }

  /** S3 handles Range and conditional requests; its answer is passed on as it arrives. */
  private async sendFromS3(
    s3: S3Files,
    req: Request,
    res: Response,
    filename: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const file = await s3.open(filename, req.headers.range, req.headers['if-none-match']);
    if (file.status === HttpStatus.NOT_FOUND) throw new NotFoundException();
    if (file.status === HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE) {
      throw new HttpException('Range not satisfiable', file.status);
    }
    res.status(file.status).set({ ...headers, ...file.headers });
    if (!file.body || req.method === 'HEAD') {
      file.body?.destroy();
      res.end();
      return;
    }
    // The only failure left is a broken transfer, often a closed tab. It also closes the S3 side.
    await pipeline(file.body, res).catch(() => undefined);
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

/** Header with the original name: plain letters first, then the exact name for browsers. */
function disposition(type: 'inline' | 'attachment', name: string): string {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `${type}; filename="${name.replace(/[^\w.+-]/g, '_')}"; filename*=UTF-8''${encoded}`;
}
