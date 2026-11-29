import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Logger,
  Post,
  Query,
  Req,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import type { Request } from 'express';
import { Public } from 'src/common/decorators/public.decorator';
import type { Env } from 'src/config/env.schema';
import { QUEUE_NAMES, type WebhookJobData } from 'src/queues/queue.constants';
import { WhatsAppService } from 'src/whatsapp/whatsapp.service';

@ApiExcludeController()
@Controller('webhooks/whatsapp')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    @InjectQueue(QUEUE_NAMES.WEBHOOK) private readonly queue: Queue<WebhookJobData>,
    private readonly whatsapp: WhatsAppService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Meta verification handshake. */
  @Public()
  @Get()
  verify(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ): string {
    const expected = this.config.get('META_WEBHOOK_VERIFY_TOKEN', { infer: true });
    if (mode === 'subscribe' && token === expected) {
      return challenge;
    }
    throw new UnauthorizedException('Verification failed');
  }

  /** Inbound event. Acknowledge fast, enqueue for processing. */
  @Public()
  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-unibox-gateway-signature') gatewaySignature: string | undefined,
  ): Promise<{ ok: true }> {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    if (!this.whatsapp.verifyWebhookSignature(raw, signature, gatewaySignature)) {
      throw new UnauthorizedException('Invalid signature');
    }
    if (!req.body) throw new BadRequestException('Empty payload');

    await this.queue.add('inbound', {
      payload: req.body,
      receivedAt: new Date().toISOString(),
    });
    return { ok: true };
  }
}
