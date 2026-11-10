export const QUEUE_NAMES = {
  WEBHOOK: 'whatsapp-webhook',
  OUTBOUND: 'whatsapp-outbound',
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
