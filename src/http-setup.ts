import { ValidationPipe, VersioningType, type RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type NextFunction, type Request, type Response } from 'express';
import type { Env } from './config/env.schema';
import { clientNetwork } from './common/rate-limit/client-ip';
import { RateLimitService, type Limit } from './common/rate-limit/rate-limit.service';

/** Meta sends at most 3 MB: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview */
const CLOUD_BODY_LIMIT = '4mb';
/** Gateway webhooks carry inline base64 media. */
const GATEWAY_BODY_LIMIT = '25mb';

/** Webhooks we refused, so that strangers cannot keep us reading large bodies. Real events never count. */
const refusedWebhooks = (ip = ''): Limit[] => [
  { name: 'webhook', key: clientNetwork(ip).near, max: 60, windowMs: 5 * 60_000 },
];

/** PostgreSQL cannot store the NUL character, so one in a message would make saving it fail. */
const withoutNul = (_key: string, value: unknown): unknown =>
  typeof value === 'string' ? value.replace(/\0/g, '') : value;

/** How every request is checked. Texts become the type of the field: see `AsSent` for yes/no fields. */
export const validation = (): ValidationPipe =>
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

/** Body parsing and public paths. Shared with the HTTP tests, because the order matters. */
export function setUpHttp(app: NestExpressApplication): void {
  const limits = app.get(RateLimitService);
  const gatewayOn = app.get<ConfigService<Env, true>>(ConfigService).get('UNOFFICIAL_ENABLED', { infer: true });
  const parser = (limit: string) =>
    json({
      limit,
      reviver: withoutNul,
      verify: (req, _res, buf) => {
        (req as RawBodyRequest<Request>).rawBody = buf;
      },
    });
  const parseCloud = parser(CLOUD_BODY_LIMIT);
  const parseGateway = parser(GATEWAY_BODY_LIMIT);
  // Before the general parser, which refuses large bodies but ignores those already parsed here.
  app.use(['/webhooks', '/v1/webhooks'], (req: Request, res: Response, next: NextFunction) => {
    const limit = refusedWebhooks(req.ip);
    limits.check(limit).then(() => {
      res.once('finish', () => {
        if ([400, 401, 413].includes(res.statusCode)) limits.hit(limit).catch(() => undefined);
      });
      (gatewayOn && req.path.startsWith('/unofficial') ? parseGateway : parseCloud)(req, res, next);
    }, next);
  });
  app.useBodyParser('json', { reviver: withoutNul });

  app.setGlobalPrefix('api', { exclude: ['health', 'webhooks/whatsapp', 'webhooks/unofficial'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
}
