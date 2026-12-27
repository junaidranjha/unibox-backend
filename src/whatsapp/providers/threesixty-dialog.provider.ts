import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from 'src/config/env.schema';
import type { IWhatsAppProvider } from './whatsapp-provider.interface';
import type {
  DownloadedMedia,
  DownloadMediaRequest,
  SendMediaRequest,
  SendReactionRequest,
  SendTextRequest,
  SendTextResponse,
  WhatsAppRoute,
} from '../whatsapp.types';
import { WhatsAppSendError } from '../send-error';
import {
  fetchFile,
  lookUpMedia,
  sendCloudMedia,
  sendCloudReaction,
  sendCloudText,
  type CloudEndpoint,
} from './cloud-api';

/**
 * 360dialog Cloud-API-hosted client. 360dialog proxies Meta's Cloud API, so
 * payloads match Meta's shape — the differences are the base URL and the
 * `D360-API-KEY` header (the per-channel key lives in req.accessToken).
 */
@Injectable()
export class ThreeSixtyDialogProvider implements IWhatsAppProvider {
  readonly name = 'THREESIXTYDIALOG' as const;
  private readonly apiBase: string;

  constructor(config: ConfigService<Env, true>) {
    this.apiBase = config.get('THREESIXTY_API_BASE', { infer: true });
  }

  sendText(req: SendTextRequest): Promise<SendTextResponse> {
    return sendCloudText(this.endpoint(req), req);
  }

  sendMedia(req: SendMediaRequest): Promise<SendTextResponse> {
    return sendCloudMedia(this.endpoint(req), req);
  }

  sendTemplate(): Promise<SendTextResponse> {
    return Promise.reject(new WhatsAppSendError('approved messages not built for 360dialog', 'This number cannot send approved messages.', false));
  }

  /** Not tried with 360dialog. The app does not offer it. */
  sendNumberRequest(): Promise<SendTextResponse> {
    return Promise.reject(new WhatsAppSendError('not supported through 360dialog', 'This number cannot ask for a phone number.', false));
  }

  sendReaction(req: SendReactionRequest): Promise<SendTextResponse> {
    return sendCloudReaction(this.endpoint(req), req);
  }

  /** 360dialog answers with Meta's file address; the file must be fetched through their own host. */
  async downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia> {
    const headers = { 'D360-API-KEY': req.accessToken };
    const { url, mimeType } = await lookUpMedia(this.apiBase, req.mediaId, headers);
    const file = await fetchFile(new URL(`${url.pathname}${url.search}`, this.apiBase).href, headers);
    return { ...file, mimeType: mimeType ?? file.mimeType };
  }

  private endpoint(route: WhatsAppRoute): CloudEndpoint {
    return {
      name: '360dialog',
      messagesUrl: `${this.apiBase}/messages`,
      mediaUrl: `${this.apiBase}/media`,
      headers: { 'D360-API-KEY': route.accessToken },
    };
  }
}
