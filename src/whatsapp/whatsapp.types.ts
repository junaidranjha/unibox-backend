// Shape of relevant Meta WhatsApp Cloud API payloads.
// Narrow to what ingeniousTrio consumes; extend as more types are supported.

export interface MetaWebhookValue {
  messaging_product?: 'whatsapp';
  metadata?: { display_phone_number: string; phone_number_id: string }; // absent in account events
  /** Meta leaves out `wa_id` where it leaves out the phone number of a message. */
  contacts?: Array<{ wa_id?: string; user_id?: string; profile?: { name?: string; username?: string } }>;
  messages?: MetaMessage[];
  statuses?: MetaMessageStatus[];
  // The rest is only for numbers that are also used in the WhatsApp Business app.
  message_echoes?: MetaMessage[]; // sent from the phone or a device linked to it
  history?: MetaHistoryChunk[];
  state_sync?: MetaContactChange[];
  // Account events
  event?: string;
  waba_info?: { waba_id?: string; partner_app_id?: string };
  disconnection_info?: { reason?: string; initiated_by?: string };
  restriction_info?: Array<{ restriction_type?: string; expiration?: number | string }>; // unix seconds
  /** Which rule was broken. */
  violation_info?: { violation_type?: string };
  ban_info?: { waba_ban_state?: string; waba_ban_date?: string };
  // Events about a template. The language is written with a hyphen here, and with _ everywhere else.
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_category?: string;
  reason?: string | null;
  other_info?: { title?: string };
  rejection_info?: { reason?: string; recommendation?: string };
  previous_category?: string;
  new_category?: string; // the current one, also when a change is only announced
  correct_category?: string; // the one that comes
  category_update_timestamp?: number; // unix seconds
}

export interface MetaWebhookChange {
  value: MetaWebhookValue;
  field: string;
}

export interface MetaWebhookEntry {
  id: string; // the WhatsApp Business account, or our own business in some account events
  time?: number; // unix seconds
  changes: MetaWebhookChange[];
}

export interface MetaWebhookPayload {
  object: 'whatsapp_business_account';
  entry: MetaWebhookEntry[];
}

export interface MetaMessage extends MetaMessageContent {
  /** Left out when Meta may not share the customer's phone number. `from_user_id` is always there. */
  from?: string;
  from_user_id?: string;
  /** Only on messages sent from the phone, and left out in the same way. */
  to?: string;
  to_user_id?: string;
  id: string;
  timestamp: string;
  /** Text, image, and so on. Any other value is stored as an unsupported message. */
  type: string;
  errors?: Array<{ code: number }>;
  /** A notice about the customer: `user_changed_number` or `user_changed_user_id`. */
  system?: {
    type?: string;
    /** The new number, left out when Meta may not share it. */
    wa_id?: string;
    user_id?: string;
    previous_user_id?: string;
  };
  /** Without an emoji the reaction was taken back. */
  reaction?: { message_id?: string; emoji?: string };
  revoke?: { original_message_id?: string };
  edit?: { original_message_id?: string; message?: MetaMessageContent & { type: string } };
  /** Imported messages only. Meta's pages disagree on upper or lower case. */
  history_context?: { status?: string };
}

/** Older messages. Pieces arrive in any order, and one piece can hold thousands of messages. */
export interface MetaHistoryChunk {
  metadata?: { phase?: number; chunk_order?: number; progress?: number };
  /** `id` is the customer's phone number, left out when Meta may not share it. */
  threads?: Array<{ id?: string; context?: { wa_id?: string; user_id?: string; username?: string }; messages?: MetaMessage[] }>;
  errors?: Array<{ code: number }>;
}

/** `add` is also sent when a name changes. A removed contact comes without its names. */
export interface MetaContactChange {
  type: string;
  action: 'add' | 'remove';
  contact?: { full_name?: string; first_name?: string; phone_number?: string; user_id?: string };
  metadata?: { timestamp?: string }; // unix seconds
}

export interface MetaMessageContent {
  text?: { body: string };
  image?: { id: string; mime_type: string; caption?: string };
  video?: { id: string; mime_type: string; caption?: string };
  audio?: { id: string; mime_type: string; voice?: boolean };
  document?: { id: string; mime_type: string; filename?: string; caption?: string };
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  /** Without a name when somebody shares their own number. */
  contacts?: Array<{
    name?: { formatted_name?: string };
    phones?: Array<{ phone?: string; wa_id?: string }>;
    vcard?: string;
    origin?: string;
  }>;
  /** Buttons of a template. */
  button?: { text?: string; payload?: string };
  interactive?: { type?: string; button_reply?: { title?: string }; list_reply?: { title?: string; description?: string } };
}

export interface MetaMessageStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  recipient_id?: string; // left out when Meta may not share the phone number
  recipient_user_id?: string;
  errors?: Array<{ code: number; title: string; message: string }>;
  /** Only in some of the events of a message: that it was sent, or that it was delivered or read. */
  pricing?: MetaPricing;
}

export interface MetaPricing {
  type?: string; // regular, free_customer_service, free_entry_point…
  category?: string; // "service" for a reply in our own words, or the kind of an approved message
  subtype?: string; // why a reply is free: free_tier or paid_exempt
}

export interface WhatsAppRoute {
  provider: 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL';
  // Meta phone_number_id; 360dialog phone_number_id; or, for UNOFFICIAL, the OpenWA gateway session id
  // (equal to the number's synthesized phoneNumberId — one key for both send routing and inbound).
  phoneNumberId: string;
  accessToken: string; // Meta token OR 360dialog D360-API-KEY OR UNOFFICIAL gateway per-session API key
}

/** A phone number, E.164 without the +. Or WhatsApp's id of a customer who hides theirs, on official numbers only. */
export type Address = string | { userId: string };

/** Asked at the last moment, so that nothing goes to a number that stopped being the customer's meanwhile. */
export type AddressNow = Address | (() => Promise<Address>);

export interface SendTextRequest extends WhatsAppRoute {
  to: AddressNow;
  body: string;
  /** WhatsApp id of the message to quote. Not for QR numbers. */
  replyTo?: string;
}

/** An approved message, by its name at Meta. */
export interface SendTemplateRequest extends WhatsAppRoute {
  to: AddressNow;
  name: string;
  language: string;
  /** For its blanks, in their order. */
  values: string[];
  /** Meta counts it as MARKETING right now, and takes that at another address. */
  isAdvertising: boolean;
}

export interface SendReactionRequest extends WhatsAppRoute {
  to: AddressNow;
  /** WhatsApp id of the customer's message. */
  messageId: string;
  /** Null takes the reaction back. */
  emoji: string | null;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'document';

export interface SendMediaRequest extends WhatsAppRoute {
  to: AddressNow;
  kind: MediaKind;
  data: Buffer;
  mimeType: string;
  fileName?: string;
  caption?: string;
  replyTo?: string;
}

export interface SendTextResponse {
  waMessageId: string;
  /** The customer's own id. For some countries, such as Mexico, it differs from the number we sent to. */
  waId?: string;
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
  /** When someone last connected it through Embedded Signup. */
  lastOnboardedAt?: Date;
}

/** Whether Meta lets a number send, and the codes of what is in the way. */
export interface SendingHealth {
  canSend: boolean;
  isUnlimited: boolean;
  codes: number[];
}

/** Whose an account is, and how many people a day its numbers may write to first. */
export interface MetaLimit {
  businessId: string | null;
  /** -1: no limit. */
  perDay: number | null;
}

/** What Meta copies from the WhatsApp Business app, in the order it must be asked for. */
export type PhoneAppSync = 'smb_app_state_sync' | 'history';

/** A message to be approved. Its blanks are {{1}}, {{2}} and so on, with an example for each. */
export interface NewMetaTemplate {
  name: string;
  language: string;
  category: 'UTILITY' | 'MARKETING';
  text: string;
  examples: string[];
  /** With WhatsApp's own button that shares the customer's phone number. */
  asksForNumber: boolean;
}

/** A template in Meta's list. */
export interface MetaTemplate {
  id: string;
  name: string;
  status: string;
  category?: string;
  correctCategory?: string;
  rejectedReason?: string;
}
