import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { MediaController } from 'src/media/media.controller';
import { MediaStorageService } from 'src/media/media-storage.service';
import { MediaUrlService } from 'src/media/media-url.service';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * On a local stand-in for S3, such as adobe/s3mock. Skipped unless TEST_S3_ENDPOINT is set. It must be
 * an IP address, so this can never reach a real bucket.
 */
const endpoint = process.env.TEST_S3_ENDPOINT;
if (endpoint && !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) {
  throw new Error('TEST_S3_ENDPOINT must look like http://127.0.0.1:9090');
}

(endpoint ? describe : describe.skip)('files in S3', () => {
  const bucket = `media-test-${Date.now()}`;
  const before = { ...process.env };
  let app: INestApplication;
  let storage: MediaStorageService;
  let urls: MediaUrlService;
  let mediaUrl: string | null;

  beforeAll(async () => {
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: endpoint,
      AWS_REGION: 'eu-west-2',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
    });
    await new S3Client({}).send(new CreateBucketCommand({ Bucket: bucket }));
    const env: Record<string, string> = {
      JWT_ACCESS_SECRET: 'test-secret-test-secret',
      MEDIA_S3_BUCKET: bucket,
      MEDIA_STORAGE_DIR: '/nowhere',
    };
    const module = await Test.createTestingModule({
      controllers: [MediaController],
      providers: [
        MediaUrlService,
        MediaStorageService,
        { provide: ConfigService, useValue: { get: (k: string) => env[k] } },
        {
          provide: PrismaService,
          useValue: { message: { findUnique: () => Promise.resolve({ mediaUrl }) } },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    storage = module.get(MediaStorageService);
    urls = module.get(MediaUrlService);
  });
  afterAll(async () => {
    await app?.close();
    process.env = before;
  });

  const get = (): request.Test =>
    request(app.getHttpServer()).get(urls.toClientUrl('m', '/media/any')!);

  it('stores a file and reads the same bytes back', async () => {
    const data = Buffer.from([0, 255, 1, 128, 10]);
    const url = await storage.save('chat1', data, 'image/png');
    expect(await storage.read(url)).toEqual({ data, mimeType: 'image/png' });
    await storage.remove(url);
    await expect(storage.read(url)).rejects.toThrow();
    await storage.remove(url); // deleting twice is fine
  });

  it('serves whole files, parts of files and unchanged files', async () => {
    mediaUrl = await storage.save('chat1', Buffer.from('0123456789'), 'video/mp4');
    const all = await get().expect(200);
    expect(all.body.toString()).toBe('0123456789');
    expect(all.headers).toMatchObject({
      'content-type': 'video/mp4',
      'content-length': '10',
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
    });
    expect(all.headers['cache-control']).toMatch(/^private, max-age=\d+$/);

    const part = await get().set('Range', 'bytes=2-4').expect(206);
    expect(part.body.toString()).toBe('234');
    expect(part.headers['content-range']).toBe('bytes 2-4/10');
    await get().set('Range', 'bytes=50-').expect(416);
    await get().set('If-None-Match', all.headers.etag).expect(304);
  });

  it('sends a page that could run scripts as a download', async () => {
    mediaUrl = await storage.save('chat1', Buffer.from('<script>1</script>'), 'text/html');
    const res = await get().expect(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('answers 404 without caching for a missing file', async () => {
    mediaUrl = '/media/chat1_gone.jpg';
    const res = await get().expect(404);
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('keeps working after many viewers leave in the middle', async () => {
    mediaUrl = await storage.save('chat1', Buffer.alloc(5_000_000, 'x'), 'video/mp4');
    const server = await app.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${server.address().port}${urls.toClientUrl('m', '/media/any')}`;
    const leave = async (): Promise<void> => {
      const stop = new AbortController();
      await fetch(url, { signal: stop.signal });
      stop.abort();
    };
    // More than the connections to S3 there can be, so a leaked one shows.
    for (let i = 0; i < 6; i++) await Promise.all(Array.from({ length: 50 }, leave));
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    expect((await res.arrayBuffer()).byteLength).toBe(5_000_000);
  }, 30_000);

  it('deletes all files of the given chats and no others', async () => {
    // Not all at once: on a busy computer some would wait too long for a connection.
    const save = async (chat: string, n: number): Promise<string[]> => {
      const names: string[] = [];
      while (names.length < n) {
        const some = Array.from({ length: Math.min(50, n - names.length) }, () => storage.save(chat, Buffer.from('x'), 'image/png'));
        names.push(...(await Promise.all(some)));
      }
      return names;
    };
    await save('many', 1005); // S3 lists and deletes 1000 at a time
    await save('two', 2);
    const [other] = await save('many2', 1);
    expect(await storage.removeOfConversations(['many', 'two', 'none'])).toBe(1007);
    expect((await storage.read(other)).data.toString()).toBe('x');
  }, 30_000);
});
