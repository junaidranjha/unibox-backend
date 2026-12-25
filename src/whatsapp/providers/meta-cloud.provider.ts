import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type {
  DownloadedMedia,
  DownloadMediaRequest,
  SendMediaRequest,
  SendTextRequest,
  SendTextResponse,
  WhatsAppRoute,
} from '../whatsapp.types';
import {
  fetchFile,
  lookUpMedia,
  sendCloudMedia,
  sendCloudText,
  type CloudEndpoint,
} from './cloud-api';

/**
 * Direct Meta WhatsApp Cloud API client.
 *
 * Stub rule: outside production, an empty META_APP_SECRET makes sends return a
 * fake id so local dev works offline. A send itself needs only the number's
 * access token, so in production it is always real, with or without the secret.
 */
@Injectable()
export class MetaCloudProvider implements IWhatsAppProvider {
  readonly name = 'META' as const;
  private readonly logger = new Logger(MetaCloudProvider.name);
  private readonly graphUrl: string;
  private readonly stubMode: boolean;

  constructor(config: ConfigService<Env, true>) {
    this.graphUrl = config.get('META_GRAPH_API_URL', { infer: true });
    this.stubMode =
      config.get('NODE_ENV', { infer: true }) !== 'production' &&
      !config.get('META_APP_SECRET', { infer: true });
  }

  async sendText(req: SendTextRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send text to ${req.to} via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }

    return sendCloudText(this.endpoint(req), req);
  }

  async sendMedia(req: SendMediaRequest): Promise<SendTextResponse> {
    if (this.stubMode) {
      this.logger.debug(`[STUB] send ${req.kind} to ${req.to} via ${req.phoneNumberId}`);
      return { waMessageId: `wamid.stub.${randomUUID()}` };
    }
    return sendCloudMedia(this.endpoint(req), req);
  }

  async downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia> {
    const headers = { Authorization: `Bearer ${req.accessToken}` };
    const { url, mimeType } = await lookUpMedia(this.graphUrl, req.mediaId, headers);
    // The token goes with this request, so only to Meta.
    if (url.protocol !== 'https:' || !/(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(url.hostname)) {
      throw new Error(`Media download refused: unexpected host ${url.hostname}`);
    }
    const file = await fetchFile(url.href, headers);
    return { ...file, mimeType: mimeType ?? file.mimeType };
  }

  private endpoint(route: WhatsAppRoute): CloudEndpoint {
    const base = `${this.graphUrl}/${route.phoneNumberId}`;
    return {
      name: 'Meta',
      messagesUrl: `${base}/messages`,
      mediaUrl: `${base}/media`,
      headers: { Authorization: `Bearer ${route.accessToken}` },
    };
  }
}
