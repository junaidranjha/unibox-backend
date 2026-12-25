import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { setUpHttp } from './http-setup';
import { CorsIoAdapter } from './realtime/cors-io.adapter';
import type { Env } from './config/env.schema';
import { APP_NAME } from 'src/common/brand';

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

  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }) ?? 0);
  setUpHttp(app);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // On SIGTERM, finish running jobs and requests before stopping.
  app.enableShutdownHooks();

  // The API description is for development; production does not publish it.
  const docs = config.get('NODE_ENV', { infer: true }) !== 'production';
  if (docs) {
    const swagger = new DocumentBuilder()
      .setTitle(`${APP_NAME} API`)
      .setDescription('Multi-tenant WhatsApp Business inbox')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, swagger));
  }

  const port = config.get('PORT', { infer: true });
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`${APP_NAME} API listening on :${port}${docs ? ' (docs: /api/docs)' : ''}`);
}

void bootstrap();
