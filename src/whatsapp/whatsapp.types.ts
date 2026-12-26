// Shape of relevant Meta WhatsApp Cloud API payloads.
// Narrow to what ingeniousTrio consumes; extend as more types are supported.

export interface MetaWebhookChange {
  value: {
    messaging_product: 'whatsapp';
    metadata: { display_phone_number: string; phone_number_id: string };
    contacts?: Array<{ wa_id: string; profile: { name: string } }>;
    messages?: MetaInboundMessage[];
    statuses?: MetaMessageStatus[];
  };
  field: string;
}

export interface MetaWebhookEntry {
  id: string;
  changes: MetaWebhookChange[];
}

export interface MetaWebhookPayload {
  object: 'whatsapp_business_account';
  entry: MetaWebhookEntry[];
}

export interface MetaInboundMessage {
  from: string;
  id: string;
  timestamp: string;
  type: 'text' | 'image' | 'video' | 'audio' | 'document' | 'location';
  text?: { body: string };
  image?: { id: string; mime_type: string; caption?: string };
  video?: { id: string; mime_type: string; caption?: string };
  audio?: { id: string; mime_type: string; voice?: boolean };
  document?: { id: string; mime_type: string; filename?: string; caption?: string };
  location?: { latitude: number; longitude: number; name?: string; address?: string };
}

export interface MetaMessageStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  recipient_id: string;
  errors?: Array<{ code: number; title: string; message: string }>;
}

export interface WhatsAppRoute {
  provider: 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL';
  // Meta phone_number_id; 360dialog phone_number_id; or, for UNOFFICIAL, the OpenWA gateway session id
  // (equal to the number's synthesized phoneNumberId — one key for both send routing and inbound).
  phoneNumberId: string;
  accessToken: string; // Meta token OR 360dialog D360-API-KEY OR UNOFFICIAL gateway per-session API key
}

export interface SendTextRequest extends WhatsAppRoute {
  to: string; // E.164 without the +
  body: string;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'document';

export interface SendMediaRequest extends WhatsAppRoute {
  to: string;
  kind: MediaKind;
  data: Buffer;
  mimeType: string;
  fileName?: string;
  caption?: string;
}

export interface SendTextResponse {
  waMessageId: string;
}

export interface DownloadMediaRequest extends WhatsAppRoute {
  /** Cloud API media id, or the WhatsApp message id for the gateway. */
  mediaId: string;
  /** Gateway only: the chat the message is in. */
  chatId?: string;
}

export interface DownloadedMedia {
  data: Buffer;
  mimeType: string;
}

/** A phone number in a WhatsApp Business Account, as Meta itself describes it. */
export interface MetaPhone {
  id: string;
  displayPhone: string;
  verifiedName?: string;
}
