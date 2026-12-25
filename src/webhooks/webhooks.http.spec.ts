import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import type { Env } from 'src/config/env.schema';
import { setUpHttp } from 'src/http-setup';
import { QUEUE_NAMES } from 'src/queues/queue.constants';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';
import { UnofficialWebhookController } from './unofficial-webhook.controller';
import { WebhooksController } from './webhooks.controller';

const META_SECRET = 'meta-app-secret';
const D360_SECRET = 'threesixty-secret';
const GATEWAY_SECRET = 'gateway-secret-01';
const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('webhook routes over HTTP', () => {
  let app: NestExpressApplication;
  const queue = { add: jest.fn() };

  async function start(values: Partial<Env>) {
    const env: Partial<Env> = { NODE_ENV: 'production', UNOFFICIAL_ENABLED: true, ...values };
    const config = { get: (key: keyof Env) => env[key] ?? '' } as unknown as ConfigService<Env, true>;
    const module = await Test.createTestingModule({
      controllers: [WebhooksController, UnofficialWebhookController],
      providers: [
        { provide: getQueueToken(QUEUE_NAMES.WEBHOOK), useValue: queue },
        { provide: ConfigService, useValue: config },
        {
          provide: WhatsAppService,
          useValue: new WhatsAppService(config, {} as never, {} as never, {} as never),
        },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
    setUpHttp(app);
    await app.init();
  }

  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    request(app.getHttpServer())
      .post(path)
      .set({ 'Content-Type': 'application/json', ...headers })
      .send(body);

  beforeEach(() => queue.add.mockClear());
  afterEach(() => app.close());

  describe.each(['', '/v1'])('under "%s/webhooks"', (prefix) => {
    beforeEach(() =>
      start({
        META_APP_SECRET: META_SECRET,
        THREESIXTY_WEBHOOK_SECRET: D360_SECRET,
        UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: GATEWAY_SECRET,
        META_WEBHOOK_VERIFY_TOKEN: 'verify-me',
      }),
    );

    it('answers the Meta handshake', async () => {
      await request(app.getHttpServer())
        .get(`${prefix}/webhooks/whatsapp`)
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '42' })
        .expect(200, '42');
    });

    it('queues signed events with the authenticated source', async () => {
      // Odd spacing proves the raw bytes are verified, not re-serialised JSON.
      const cloud = '{ "object":"whatsapp_business_account",  "entry":[] }';
      const gateway = '{ "event":"message.received",  "sessionId":"s1" }';
      await post(`${prefix}/webhooks/whatsapp`, cloud, {
        'X-Hub-Signature-256': sign(META_SECRET, cloud),
      }).expect(200);
      await post(`${prefix}/webhooks/whatsapp`, cloud, {
        'X-Unibox-Webhook-Secret': D360_SECRET,
      }).expect(200);
      await post(`${prefix}/webhooks/unofficial`, gateway, {
        'X-OpenWA-Signature': sign(GATEWAY_SECRET, gateway),
      }).expect(200);
      expect(queue.add.mock.calls.map(([, data]) => data.source)).toEqual([
        'META',
        'THREESIXTYDIALOG',
        'UNOFFICIAL',
      ]);
    });

    it('accepts a photo inside the event, and drops NUL characters', async () => {
      const body = JSON.stringify({ sessionId: 's1', text: 'a\0b', file: 'x'.repeat(5_000_000) });
      await post(`${prefix}/webhooks/unofficial`, body, {
        'X-OpenWA-Signature': sign(GATEWAY_SECRET, body),
      }).expect(200);
      expect(queue.add.mock.calls[0][1].payload.text).toBe('ab');
    });

    it('rejects unsigned events', async () => {
      await post(`${prefix}/webhooks/whatsapp`, '{}').expect(401);
      await post(`${prefix}/webhooks/unofficial`, '{"sessionId":"s1"}').expect(401);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  it('rejects gateway events while QR numbers are off', async () => {
    await start({ UNOFFICIAL_ENABLED: false, UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: GATEWAY_SECRET });
    const body = '{"event":"message.received","sessionId":"s1"}';
    await post('/webhooks/unofficial', body, {
      'X-OpenWA-Signature': sign(GATEWAY_SECRET, body),
    }).expect(401);
    expect(queue.add).not.toHaveBeenCalled();
  });
});
