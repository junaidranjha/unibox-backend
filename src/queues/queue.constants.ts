export const QUEUE_NAMES = {
  WEBHOOK: 'whatsapp-webhook',
  OUTBOUND: 'whatsapp-outbound',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export interface WebhookJobData {
  // Opaque Meta payload. Processor parses + persists.
  payload: unknown;
  receivedAt: string;
}
