import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  Req,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { Public } from 'src/common/decorators/public.decorator';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES, type WebhookJobData } from 'src/queues/queue.constants';

/**
 * Inbound webhook receiver for the OpenWA (unofficial) gateway.
 *
 * OpenWA delivers events as JSON with an envelope { event, sessionId, data, ... } and signs them
 * with HMAC-SHA256(body, SECRET) in X-OpenWA-Signature: sha256=<hex>. We verify the signature,
 * enqueue the job, and let the processor translate it into our internal model.
 */
@ApiExcludeController()
@Controller('webhooks/unofficial')
export class UnofficialWebhookController {
  private readonly logger = new Logger(UnofficialWebhookController.name);

  constructor(
    @InjectQueue(QUEUE_NAMES.WEBHOOK) private readonly queue: Queue<WebhookJobData>,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Public()
  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-openwa-signature') signature: string | undefined,
  ): Promise<{ ok: true }> {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    this.verifySignature(raw, signature);

    const body = req.body as Record<string, unknown> | undefined;
    if (!body) throw new BadRequestException('Empty payload');

    const event = typeof body.event === 'string' ? body.event : 'unknown';
    const sessionId =
      typeof body.sessionId === 'string'
        ? body.sessionId
        : typeof (body.data as Record<string, unknown> | undefined)?.sessionId === 'string'
          ? ((body.data as Record<string, unknown>).sessionId as string)
          : '';

    if (!sessionId) {
      this.logger.warn(`Unofficial webhook ${event} has no sessionId; dropping`);
      return { ok: true };
    }

    await this.queue.add('unofficial-inbound', {
      kind: 'unofficial',
      sessionId,
      event,
      payload: body,
      receivedAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  private verifySignature(raw: Buffer, header: string | undefined): void {
    const secret = this.config.get('UNOFFICIAL_GATEWAY_WEBHOOK_SECRET', { infer: true });
    if (!secret) {
      // No secret configured => accept everything (dev convenience). In production, set the secret.
      return;
    }
    if (!header) throw new UnauthorizedException('Missing signature');
    const provided = header.startsWith('sha256=') ? header.slice('sha256='.length) : header;
    const expected = createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(provided, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Invalid signature');
    }
  }
}
