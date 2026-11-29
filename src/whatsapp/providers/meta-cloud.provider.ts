import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type { SendTextRequest, SendTextResponse } from '../whatsapp.types';

/**
 * Direct Meta WhatsApp Cloud API client.
 *
 * TODO: When plugging in real Meta credentials, the stub path returns a fake
 * id; it is used whenever META_APP_SECRET is unset so local dev works offline.
 */
@Injectable()
export class MetaCloudProvider implements IWhatsAppProvider {
  readonly name = 'META' as const;
  private readonly logger = new Logger(MetaCloudProvider.name);
  private readonly graphUrl: string;
  private readonly stubMode: boolean;

  constructor(config: ConfigService<Env, true>) {
    this.graphUrl = config.get('META_GRAPH_API_URL', { infer: true });
    this.stubMode = !config.get('META_APP_SECRET', { infer: true });
  }

  async sendText(req: SendTextRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send text to ${req.to} via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }

    const url = `${this.graphUrl}/${req.phoneNumberId}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${req.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: req.to,
        type: 'text',
        text: { preview_url: false, body: req.body },
      }),
    });

    if (!res.ok) {
      throw new Error(`Meta send failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { messages: Array<{ id: string }> };
    return { waMessageId: data.messages[0].id };
  }
}
