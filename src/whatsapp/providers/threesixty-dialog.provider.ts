import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type { SendTextRequest, SendTextResponse } from '../whatsapp.types';

/**
 * 360dialog Cloud-API-hosted client. 360dialog proxies Meta's Cloud API, so
 * payloads match Meta's shape — the differences are the base URL and the
 * `D360-API-KEY` header (the per-channel key lives in req.accessToken).
 */
@Injectable()
export class ThreeSixtyDialogProvider implements IWhatsAppProvider {
  readonly name = 'THREESIXTYDIALOG' as const;
  private readonly logger = new Logger(ThreeSixtyDialogProvider.name);
  private readonly apiBase: string;

  constructor(config: ConfigService<Env, true>) {
    this.apiBase = config.get('THREESIXTY_API_BASE', { infer: true });
  }

  async sendText(req: SendTextRequest): Promise<SendTextResponse> {
    const res = await fetch(`${this.apiBase}/messages`, {
      method: 'POST',
      headers: {
        'D360-API-KEY': req.accessToken,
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
      throw new Error(`360dialog send failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { messages: Array<{ id: string }> };
    return { waMessageId: data.messages[0].id };
  }
}
