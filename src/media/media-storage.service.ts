import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Env } from 'src/config/env.schema';
import { STORED_MEDIA_PREFIX } from './media-url.service';
import { S3Files } from './s3-files';
import { storedFilename } from './stored-filename';

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gpp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};
const TYPES = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));

/** Private files of chats. They are only ever served through signed links (see MediaController). */
@Injectable()
export class MediaStorageService {
  /** Set when files live in S3 instead of on this server's disk. */
  readonly s3?: S3Files;

  constructor(private readonly config: ConfigService<Env, true>) {
    const bucket = config.get('MEDIA_S3_BUCKET', { infer: true });
    if (bucket) this.s3 = new S3Files(bucket);
  }

  /**
   * Store a file and return the value for Message.mediaUrl. WhatsApp message ids are unique only
   * within a conversation, so `key` must be too: the conversation id is part of the name.
   */
  async save(
    conversationId: string,
    data: Buffer,
    mimeType: string,
    key: string = randomUUID(),
  ): Promise<string> {
    if (data.length === 0) throw new Error('Refusing to store an empty file');
    const type = mimeType.split(';')[0].trim().toLowerCase();
    const ext = EXTENSIONS[type] ?? (type.split('/')[1]?.replace(/[^a-z0-9.+-]/g, '') || 'bin');
    const name = `${conversationId}_${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.${ext}`;
    if (this.s3) {
      await this.s3.save(name, data);
    } else {
      const dir = this.config.get('MEDIA_STORAGE_DIR', { infer: true });
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, name), data);
    }
    return `${STORED_MEDIA_PREFIX}${name}`;
  }

  /** Read a stored file back, for sending it again. */
  async read(mediaUrl: string | null): Promise<{ data: Buffer; mimeType: string }> {
    const name = storedFilename(mediaUrl);
    if (!name) throw new Error('Not a stored file');
    const data = this.s3
      ? await this.s3.read(name)
      : await readFile(join(this.config.get('MEDIA_STORAGE_DIR', { infer: true }), name));
    return { data, mimeType: TYPES[extname(name).slice(1)] ?? 'application/octet-stream' };
  }

  /**
   * Delete every file of these chats, found by the chat id in its name. That includes files no message
   * points to. Throws if one could not be deleted.
   */
  async removeOfConversations(conversationIds: string[]): Promise<number> {
    if (this.s3) {
      let count = 0;
      for (const id of conversationIds) count += await this.s3.removeStartingWith(`${id}_`);
      return count;
    }
    const ids = new Set(conversationIds);
    const dir = this.config.get('MEDIA_STORAGE_DIR', { infer: true });
    const names = await readdir(dir).catch(unlessMissing([] as string[]));
    const mine = names.filter((name) => ids.has(name.slice(0, name.indexOf('_'))));
    for (const name of mine) await unlink(join(dir, name)).catch(unlessMissing(undefined));
    return mine.length;
  }

  async remove(mediaUrl: string): Promise<void> {
    const name = storedFilename(mediaUrl);
    if (!name) return;
    if (this.s3) return this.s3.remove(name).catch(() => undefined);
    await unlink(join(this.config.get('MEDIA_STORAGE_DIR', { infer: true }), name)).catch(
      () => undefined,
    );
  }
}

/** For catch(): a file or folder that is not there counts as deleted. */
const unlessMissing =
  <T>(value: T) =>
  (err: NodeJS.ErrnoException): T => {
    if (err.code !== 'ENOENT') throw err;
    return value;
  };
