export const QUEUE_NAMES = {
  WEBHOOK: 'whatsapp-webhook',
  OUTBOUND: 'whatsapp-outbound',
  /** One job = one number. Payload = HistorySyncJobData. See history-sync.processor.ts. */
  HISTORY_SYNC: 'whatsapp-history-sync',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export type WebhookJobData =
  | {
      kind?: 'meta';
      // Opaque Meta payload. Processor parses + persists.
      payload: unknown;
      receivedAt: string;
    }
  | {
      kind: 'unofficial';
      sessionId: string;
      event: string;
      payload: unknown;
      receivedAt: string;
    };

/**
 * Job payload for the Chapter 9 historical backfill. One job = one `WhatsAppNumber`; the worker is
 * idempotent on `waMessageId` so re-running the same job is a no-op after `COMPLETE`.
 */
export interface HistorySyncJobData {
  numberId: string;
  /** Carried for the processor log line; the worker re-reads the row to get the live state. */
  organizationId: string;
  /** `trigger_ready` on first-ready, `manual` when re-armed via the controller. */
  trigger: 'trigger_ready' | 'manual';
}
