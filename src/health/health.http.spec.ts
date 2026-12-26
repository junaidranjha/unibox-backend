import { getQueueToken } from '@nestjs/bullmq';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ConfigService } from '@nestjs/config';
import { RateLimitService } from 'src/common/rate-limit/rate-limit.service';
import { setUpHttp } from 'src/http-setup';
import { PrismaService } from 'src/prisma/prisma.service';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { HealthController } from './health.controller';

describe('GET /health', () => {
  let app: NestExpressApplication;
  const queryRaw = jest.fn();
  const info = jest.fn();

  beforeEach(async () => {
    queryRaw.mockReset().mockResolvedValue([]);
    info.mockReset().mockResolvedValue('');
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: RateLimitService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => false } },
        { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
        { provide: getQueueToken(QUEUE_NAMES.WEBHOOK), useValue: { client: Promise.resolve({ info }) } },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    setUpHttp(app);
    await app.init();
  });
  afterEach(() => app.close());

  it('answers 200 while the database and Redis answer', () =>
    request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' }));

  it('answers 503 when the database fails', async () => {
    queryRaw.mockRejectedValue(new Error('secret host name'));
    const res = await request(app.getHttpServer()).get('/health').expect(503);
    expect(JSON.stringify(res.body)).not.toContain('secret host name');
  });

  it('answers 503 when Redis does not answer', async () => {
    info.mockReturnValue(new Promise(() => undefined));
    await request(app.getHttpServer()).get('/health').expect(503);
  });
});
