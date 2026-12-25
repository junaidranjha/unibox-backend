import type {
  DownloadedMedia,
  DownloadMediaRequest,
  SendMediaRequest,
  SendTextRequest,
  SendTextResponse,
} from '../whatsapp.types';

/** Sends reject with a WhatsAppSendError, which says whether trying again is safe. */
export interface IWhatsAppProvider {
  readonly name: 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL';
  sendText(req: SendTextRequest): Promise<SendTextResponse>;
  sendMedia(req: SendMediaRequest): Promise<SendTextResponse>;
  downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia>;
}
