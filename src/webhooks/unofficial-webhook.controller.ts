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
  VERSION_NEUTRAL,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import type { Request } from 'express';
import { Public } from 'src/common/decorators/public.decorator';
import { QUEUE_NAMES, type WebhookJobData } from 'src/queues/queue.constants';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';

/**
 * Inbound webhook receiver for the OpenWA (unofficial) gateway.
 *
 * OpenWA delivers events as JSON with an envelope { event, sessionId, data, ... } and signs them
 * with HMAC-SHA256(body, SECRET) in X-OpenWA-Signature: sha256=<hex>. We verify the signature,
 * enqueue the job, and let the processor translate it into our internal model. Everything is rejected
 * while UNOFFICIAL_ENABLED is false.
 *
 * Served at /webhooks/unofficial, and at /v1/webhooks/unofficial for sessions registered before the
 * unversioned path worked.
 */
@ApiExcludeController()
@Controller({ path: 'webhooks/unofficial', version: [VERSION_NEUTRAL, '1'] })
export class UnofficialWebhookController {
  private readonly logger = new Logger(UnofficialWebhookController.name);

  constructor(
    @InjectQueue(QUEUE_NAMES.WEBHOOK) private readonly queue: Queue<WebhookJobData>,
    private readonly whatsapp: WhatsAppService,
  ) {}

  @Public()
  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-openwa-signature') signature: string | undefined,
  ): Promise<{ ok: true }> {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const source = this.whatsapp.authenticateGatewayWebhook(raw, signature);
    if (!source) throw new UnauthorizedException('Invalid signature');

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
      source,
      sessionId,
      event,
      payload: body,
      receivedAt: new Date().toISOString(),
    });
    return { ok: true };
  }
}
