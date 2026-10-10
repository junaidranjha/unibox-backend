// Shape of relevant Meta WhatsApp Cloud API payloads.
// Narrow to what Unibox consumes; extend as more types are supported.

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
  audio?: { id: string; mime_type: string };
  document?: { id: string; mime_type: string; filename?: string };
  location?: { latitude: number; longitude: number; name?: string; address?: string };
}

export interface MetaMessageStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  recipient_id: string;
  errors?: Array<{ code: number; title: string; message: string }>;
}

export interface SendTextRequest {
  provider: 'META' | 'THREESIXTYDIALOG';
  phoneNumberId: string;
  accessToken: string; // Meta token OR 360dialog D360-API-KEY
  to: string; // E.164 without the +
  body: string;
}

export interface SendTextResponse {
  waMessageId: string;
}
