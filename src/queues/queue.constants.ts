export const QUEUE_NAMES = {
  WEBHOOK: 'whatsapp-webhook',
  OUTBOUND: 'whatsapp-outbound',
  MEDIA: 'whatsapp-media',
  MAIL: 'mail',
  CLEANUP: 'cleanup',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Who the webhook controller authenticated. The processor only lets a source touch numbers of its
 * own provider. UNVERIFIED happens outside production only, when the route has no secret configured.
 */
export type WebhookSource = 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL' | 'UNVERIFIED';

/** One provider event, as saved in WebhookEvent. */
export type WebhookEventData =
  | {
      kind?: 'meta';
      // Absent only on jobs queued before sources were recorded.
      source?: Exclude<WebhookSource, 'UNOFFICIAL'>;
      // Opaque Meta payload. Processor parses + persists.
      payload: unknown;
      receivedAt: string;
    }
  | {
      kind: 'unofficial';
      source?: Extract<WebhookSource, 'UNOFFICIAL' | 'UNVERIFIED'>;
      sessionId: string;
      event: string;
      payload: unknown;
      receivedAt: string;
    };

/**
 * Points at a saved event. `again` is true when it was queued before, so part of it may be done.
 * Jobs queued before events were saved hold the event itself.
 */
export type WebhookJobData = { eventId: string; again: boolean } | WebhookEventData;

/** Fetch the file of a message a customer sent. */
export interface MediaJobData {
  messageId: string;
  /** Cloud API media id, or the WhatsApp message id for the gateway. */
  mediaId: string;
  /** Gateway only. */
  chatId?: string;
}

/** Only the address: the worker makes the link, so no usable link is ever stored in Redis. */
export interface MailJobData {
  kind: 'password-reset' | 'password-changed';
  email: string;
}
