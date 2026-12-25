import { VersioningType, type RawBodyRequest } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type NextFunction, type Request, type Response } from 'express';

/** Gateway webhooks carry inline base64 media, far above the default 100 KB. */
const WEBHOOK_BODY_LIMIT = '25mb';

/** PostgreSQL cannot store the NUL character, so one in a message would make saving it fail. */
const withoutNul = (_key: string, value: unknown): unknown =>
  typeof value === 'string' ? value.replace(/\0/g, '') : value;

/** Body parsing and public paths. Shared with the HTTP tests, because the order matters. */
export function setUpHttp(app: NestExpressApplication): void {
  const parseWebhookJson = json({
    limit: WEBHOOK_BODY_LIMIT,
    reviver: withoutNul,
    verify: (req, _res, buf) => {
      (req as RawBodyRequest<Request>).rawBody = buf;
    },
  });
  // Before the general parser, which refuses large bodies but ignores those already parsed here.
  app.use(['/webhooks', '/v1/webhooks'], (req: Request, res: Response, next: NextFunction) =>
    parseWebhookJson(req, res, next),
  );
  app.useBodyParser('json', { reviver: withoutNul });

  app.setGlobalPrefix('api', { exclude: ['health', 'webhooks/whatsapp', 'webhooks/unofficial'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
}
