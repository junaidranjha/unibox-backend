import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { PrismaService } from 'src/prisma/prisma.service';
import { MediaController } from './media.controller';
import { MediaStorageService } from './media-storage.service';
import { MediaUrlService } from './media-url.service';
import { redactMediaUrl } from './redact-media-url';

describe('media endpoint', () => {
  let app: INestApplication;
  let urls: MediaUrlService;
  let base: string;
  const stored: Record<string, string> = {
    video: '/media/clip.mp4',
    html: '/media/page.html',
    svg: '/media/pic.svg+xml',
    missing: '/media/gone.jpg',
    traversal: '/media/../secret.jpg',
    encoded: '/media/..%2Fsecret.jpg',
    backslash: '/media/..\\secret.jpg',
    external: 'https://cdn.example/x.jpg',
  };

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'unibox-media-'));
    const dir = join(base, 'media');
    await mkdir(dir);
    await writeFile(join(base, 'secret.jpg'), 'secret');
    await writeFile(join(dir, 'clip.mp4'), '0123456789');
    await writeFile(join(dir, 'page.html'), '<script>1</script>');
    await writeFile(join(dir, 'pic.svg+xml'), '<svg/>');

    const env: Record<string, string> = {
      JWT_ACCESS_SECRET: 'test-secret-test-secret',
      MEDIA_STORAGE_DIR: dir,
    };
    const module = await Test.createTestingModule({
      controllers: [MediaController],
      providers: [
        MediaUrlService,
        MediaStorageService,
        { provide: ConfigService, useValue: { get: (k: string) => env[k] } },
        {
          provide: PrismaService,
          useValue: {
            message: {
              findUnique: ({ where }: any) =>
                Promise.resolve(stored[where.id] ? { mediaUrl: stored[where.id] } : null),
            },
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    urls = module.get(MediaUrlService);
  });

  afterAll(async () => {
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const link = (id: string): string => urls.toClientUrl(id, '/media/any')!;

  it('serves a signed file with private caching and nosniff', async () => {
    const res = await http().get(link('video')).expect(200);
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
  });

  it('supports Range requests', async () => {
    const res = await http().get(link('video')).set('Range', 'bytes=2-4').expect(206);
    expect(res.headers['content-range']).toBe('bytes 2-4/10');
    expect(res.body.toString()).toBe('234');
    await http().get(link('video')).set('Range', 'bytes=50-').expect(416);
  });

  it.each(['html', 'svg'])('sends %s as a download', async (id) => {
    const res = await http().get(link(id)).expect(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects missing, tampered, reused and expired signatures', async () => {
    const url = link('video');
    await http().get('/api/v1/media/video').expect(403);
    await http().get(url.replace(/sig=./, 'sig=_')).expect(403);
    await http().get(url.replace(/exp=(\d+)/, (_m, e) => `exp=${Number(e) + 900}`)).expect(403);
    await http().get(url.replace('/video?', '/html?')).expect(403);
    await http().get(`${url}&sig=x`).expect(403);

    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 6 * 3600_000 + 1000);
    try {
      await http().get(url).expect(403);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['traversal', 'encoded', 'backslash', 'external', 'missing', 'unknown'])(
    'returns 404 without caching for a %s file',
    async (id) => {
      const res = await http().get(link(id)).expect(404);
      expect(res.headers['cache-control']).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/json/);
    },
  );

  it('signs only stored media and passes other values through', () => {
    expect(link('video')).toMatch(/^\/api\/v1\/media\/video\?exp=\d+&sig=[\w-]{43}$/);
    expect(urls.toClientUrl('m', 'https://cdn.example/x.jpg')).toBe('https://cdn.example/x.jpg');
    expect(urls.toClientUrl('m', null)).toBeNull();
  });

  it('keeps the signature out of request logs', () => {
    const logged = redactMediaUrl({ url: link('video'), query: { sig: 'x' } });
    expect(logged).toEqual({ url: '/api/v1/media/video', query: undefined });
    const other = { url: '/api/v1/conversations?page=2', query: { page: '2' } };
    expect(redactMediaUrl({ ...other })).toEqual(other);
  });
});
