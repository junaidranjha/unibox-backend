import 'reflect-metadata';
import { ValidationPipe, VersioningType, type RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, type NextFunction, type Request, type Response } from 'express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { CorsIoAdapter } from './realtime/cors-io.adapter';
import type { Env } from './config/env.schema';

/** Gateway webhooks carry inline base64 media, far above the default 100 KB. */
const WEBHOOK_BODY_LIMIT = '25mb';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    rawBody: true, // populates req.rawBody for Meta webhook HMAC verification
  });
  app.useLogger(app.get(Logger));

  const config = app.get(ConfigService<Env, true>);
  const corsOrigins = config.get('CORS_ORIGINS', { infer: true }).split(',').map((s) => s.trim());
  app.enableCors({ origin: corsOrigins, credentials: true });
  app.useWebSocketAdapter(new CorsIoAdapter(app, corsOrigins));

  const parseWebhookJson = json({
    limit: WEBHOOK_BODY_LIMIT,
    verify: (req, _res, buf) => {
      (req as RawBodyRequest<Request>).rawBody = buf;
    },
  });
  // Wrapped, not passed directly: Nest skips its own JSON parser for the whole app when it finds a
  // middleware named "jsonParser". Its parser ignores bodies already parsed here.
  app.use(['/webhooks', '/v1/webhooks'], (req: Request, res: Response, next: NextFunction) =>
    parseWebhookJson(req, res, next),
  );

  app.setGlobalPrefix('api', { exclude: ['webhooks/whatsapp', 'webhooks/unofficial'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const swagger = new DocumentBuilder()
    .setTitle('Unibox API')
    .setDescription('Multi-tenant WhatsApp Business inbox')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, swagger));

  const port = config.get('PORT', { infer: true });
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Unibox API listening on :${port} (docs: /api/docs)`);
}

void bootstrap();
