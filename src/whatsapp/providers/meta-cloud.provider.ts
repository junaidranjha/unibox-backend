import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type {
  DownloadedMedia,
  DownloadMediaRequest,
  MetaPhone,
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
const LOOKUP_TIMEOUT_MS = 20_000;
/** Accounts have far fewer numbers than this. It only stops an endless list. */
const MAX_PAGES = 20;

interface PhonePage {
  data?: Array<{ id: string; display_phone_number: string; verified_name?: string }>;
  paging?: { next?: string; cursors?: { after?: string } };
}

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

  /**
   * Find a phone number in a business account. Only a token with rights to the account can list it, so
   * an answer proves that whoever gave us the token may use the number. Null: not checked, in stub mode.
   */
  async findPhone(wabaId: string, phoneNumberId: string, accessToken: string): Promise<MetaPhone | null> {
    if (this.stubMode) {
      this.logger.warn(`[STUB] phone number ${phoneNumberId} not checked with Meta`);
      return null;
    }
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, paging } = await this.listPhones(wabaId, accessToken, after);
      const phone = data?.find((p) => p.id === phoneNumberId);
      if (phone) {
        return { id: phone.id, displayPhone: phone.display_phone_number, verifiedName: phone.verified_name };
      }
      after = paging?.next && paging.cursors?.after;
      if (!after) break;
    }
    throw new BadRequestException(
      'This phone number ID is not in that WhatsApp Business account. Check both IDs.',
    );
  }

  private async listPhones(wabaId: string, accessToken: string, after?: string): Promise<PhonePage> {
    const url = new URL(`${this.graphUrl}/${encodeURIComponent(wabaId)}/phone_numbers`);
    url.searchParams.set('fields', 'id,display_phone_number,verified_name');
    url.searchParams.set('limit', '100');
    if (after) url.searchParams.set('after', after);
    let res: Response;
    let body: string;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      body = await res.text();
    } catch (err) {
      this.logger.warn(`Phone number lookup failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Meta did not answer. Try again in a minute.');
    }
    if (res.ok) return JSON.parse(body) as PhonePage;
    this.logger.warn(`Phone number lookup refused: ${res.status} ${body.slice(0, 300)}`);
    if (res.status === 429 || res.status >= 500) {
      throw new ServiceUnavailableException('Meta did not answer. Try again in a minute.');
    }
    throw new BadRequestException(
      'Meta did not accept this access token for that WhatsApp Business account. Check the account ID and the token.',
    );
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
