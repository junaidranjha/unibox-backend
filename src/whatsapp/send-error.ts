/**
 * Why a message was not sent. `message` is for logs, `reason` is what a person reads.
 * `canRetry` may be true only when the provider certainly did not take the message; when the outcome
 * is unknown, a second attempt could reach the customer twice.
 */
export class WhatsAppSendError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly canRetry: boolean,
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}

export const OUTCOME_UNKNOWN =
  'We could not confirm whether this was sent. Check the chat in WhatsApp before sending it again.';
const REFUSED = 'WhatsApp did not accept this message.';
const UNREACHABLE = 'WhatsApp could not be reached.';

/** Reasons for the Cloud API error codes people actually meet. Others get a general sentence. */
const CLOUD_REASONS: Record<number, { reason: string; canRetry: boolean }> = {
  131047: {
    reason:
      'More than 24 hours have passed since the customer last wrote. WhatsApp now only allows an approved template.',
    canRetry: false,
  },
  131026: { reason: 'WhatsApp could not deliver this. The number may not use WhatsApp.', canRetry: true },
  131049: { reason: 'WhatsApp chose not to deliver this message to the customer.', canRetry: true },
  131050: { reason: 'The customer has stopped marketing messages from you.', canRetry: false },
  131051: { reason: 'WhatsApp does not support this kind of message.', canRetry: false },
  131052: { reason: 'WhatsApp could not read this file.', canRetry: true },
  131053: { reason: 'WhatsApp could not accept this file.', canRetry: true },
  131031: { reason: 'WhatsApp has locked this business account.', canRetry: true },
  368: { reason: 'WhatsApp has temporarily restricted this number.', canRetry: true },
  190: { reason: 'The connection to this number has expired. An admin needs to renew it.', canRetry: true },
};
const RATE_LIMITS = new Set([4, 80007, 130429, 131048, 131056]);
const TOO_FAST = 'Too many messages were sent in a short time. Wait a minute, then try again.';

/** Explain a Cloud API error, from a refused request or a later "failed" status event. */
export function explainCloudError(code: number | undefined): { reason: string; canRetry: boolean } {
  if (code !== undefined && RATE_LIMITS.has(code)) return { reason: TOO_FAST, canRetry: true };
  return (code !== undefined && CLOUD_REASONS[code]) || { reason: REFUSED, canRetry: true };
}

/** Turn a non-2xx answer to a send into an error. 5xx answers do not say whether it was sent. */
export function refusedSend(provider: string, status: number, body: string): WhatsAppSendError {
  const log = `${provider} send failed (${status}): ${body.slice(0, 500)}`;
  if (status >= 500 || status === 408) return new WhatsAppSendError(log, OUTCOME_UNKNOWN, false);
  if (status === 429) return new WhatsAppSendError(log, TOO_FAST, true);
  let code: number | undefined;
  try {
    code = (JSON.parse(body) as { error?: { code?: number } }).error?.code;
  } catch {
    /* not JSON: use the general reason */
  }
  if (code === undefined && (status === 401 || status === 403)) code = 190;
  const { reason, canRetry } = explainCloudError(code);
  return new WhatsAppSendError(log, reason, canRetry);
}

/** Errors that happen before a request leaves this machine, so nothing was sent. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

export function failedRequest(provider: string, err: unknown): WhatsAppSendError {
  const code = (err as { cause?: { code?: string } }).cause?.code;
  const log = `${provider} send failed: ${(err as Error).message}${code ? ` (${code})` : ''}`;
  return code && NOT_CONNECTED.has(code)
    ? new WhatsAppSendError(log, UNREACHABLE, true)
    : new WhatsAppSendError(log, OUTCOME_UNKNOWN, false);
}
