import type { SendTextRequest, SendTextResponse } from '../whatsapp.types';

export interface IWhatsAppProvider {
  readonly name: 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL';
  sendText(req: SendTextRequest): Promise<SendTextResponse>;
}
