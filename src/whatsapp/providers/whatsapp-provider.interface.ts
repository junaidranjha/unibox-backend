import type {
  DownloadedMedia,
  DownloadMediaRequest,
  SendMediaRequest,
  SendReactionRequest,
  SendTemplateRequest,
  SendTextRequest,
  SendTextResponse,
} from '../whatsapp.types';

/** Sends reject with a WhatsAppSendError, which says whether trying again is safe. */
export interface IWhatsAppProvider {
  readonly name: 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL';
  sendText(req: SendTextRequest): Promise<SendTextResponse>;
  sendMedia(req: SendMediaRequest): Promise<SendTextResponse>;
  /** A text with WhatsApp's button that shares the customer's phone number. */
  sendNumberRequest(req: SendTextRequest): Promise<SendTextResponse>;
  /** A message that Meta approved. The only kind it takes after the 24 hours. */
  sendTemplate(req: SendTemplateRequest): Promise<SendTextResponse>;
  sendReaction(req: SendReactionRequest): Promise<SendTextResponse>;
  downloadMedia(req: DownloadMediaRequest): Promise<DownloadedMedia>;
}
