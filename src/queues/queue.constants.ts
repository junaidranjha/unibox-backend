export const QUEUE_NAMES = {
  WEBHOOK: 'whatsapp-webhook',
  OUTBOUND: 'whatsapp-outbound',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Who the webhook controller authenticated. The processor only lets a source touch numbers of its
 * own provider. UNVERIFIED happens outside production only, when the route has no secret configured.
 */
export type WebhookSource = 'META' | 'THREESIXTYDIALOG' | 'UNOFFICIAL' | 'UNVERIFIED';

export type WebhookJobData =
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
