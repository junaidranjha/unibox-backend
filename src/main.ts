import 'reflect-metadata';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import type { Env } from './config/env.schema';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    rawBody: true, // populates req.rawBody for Meta webhook HMAC verification
  });
  app.useLogger(app.get(Logger));

  const config = app.get(ConfigService<Env, true>);
  const corsOrigins = config.get('CORS_ORIGINS', { infer: true }).split(',').map((s) => s.trim());
  app.enableCors({ origin: corsOrigins, credentials: true });

  // Serve downloaded chat media (backfilled history images/video/audio) at /media/*.
  const mediaDir = config.get('MEDIA_STORAGE_DIR', { infer: true });
  app.useStaticAssets(mediaDir, { prefix: '/media/' });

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
