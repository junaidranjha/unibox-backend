import { ApprovedCategory } from '@prisma/client';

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
    /** Of the Cloud API. */
    readonly code?: number,
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}

export const OUTCOME_UNKNOWN =
  'We could not confirm whether this was sent. Check the chat in WhatsApp before sending it again.';
export const REFUSED = 'WhatsApp did not accept this message.';
const UNREACHABLE = 'WhatsApp could not be reached.';

/** The Cloud API's code for a customer who has not written in the last 24 hours. */
const REPLY_WINDOW_CLOSED = 131047;
/** Meta's code for an access token that is wrong, has run out or was withdrawn. */
export const TOKEN_REFUSED = 190;
/** Meta did not deliver a message because it has no payment method that works. */
export const PAYMENT_MISSING = 131042;
/** WhatsApp has locked or restricted the business account, so none of its numbers can send. */
export const ACCOUNT_BLOCKED = new Set([368, 131031]);
/** For numbers of Meta, where renewing the access helps. The frontend adds who can reconnect it. */
export const NEEDS_NEW_TOKEN = 'Meta no longer accepts the access token of this number.';
export const isTooLate = (code: number | undefined): boolean => code === REPLY_WINDOW_CLOSED;
/** Why nobody can answer from here, and what helps. The frontend puts "Not sent." before it. */
export const tooLateReason = (onPhoneApp: boolean): string =>
  onPhoneApp
    ? 'WhatsApp lets you reply here only within 24 hours after the customer writes to this connected number. Answer on the phone that uses this number.'
    : 'WhatsApp lets you reply only within 24 hours after the customer writes. You can answer when they write again.';

/** The answer to a request that comes too late. The app reads the code, asks for the chat again and keeps a file. */
export const replyTimeOver = (onPhoneApp: boolean) => ({
  statusCode: 400,
  error: 'Bad Request',
  code: 'REPLY_TIME_OVER',
  message: tooLateReason(onPhoneApp),
});

/** Advertising that this person gets enough of. WhatsApp holds it against the sender when they try again sooner. */
const AD_NOT_NOW = {
  reason: 'WhatsApp did not deliver this advertising, because people only get a limited amount of it. Wait at least 24 hours before you send this customer advertising again.',
  canRetry: false,
};
const AD_LIMITS = new Set([131049, 131066]);
export const isAdLimit = (code: number | undefined): boolean => code !== undefined && AD_LIMITS.has(code);

const BAD_BLANKS = { reason: 'WhatsApp did not accept what stands in the blanks. Change it, then send it again.', canRetry: false };

/** What we know about an approved message is out of date, so its state has to be read again. Another try only helps where it can change within a minute. */
const NOT_AS_WE_THINK: Record<number, { reason: string; canRetry: boolean }> = {
  131055: { reason: 'WhatsApp now counts this message as another kind. Wait a minute, then try again.', canRetry: true },
  131063: { reason: 'WhatsApp now counts this message as advertising. Wait a minute, then try again.', canRetry: true },
  132001: { reason: 'WhatsApp no longer has this approved message. Choose another one.', canRetry: false },
  132007: { reason: 'WhatsApp says this approved message breaks its rules. Choose another one.', canRetry: false },
  132015: { reason: 'WhatsApp paused this approved message. Choose another one, or wait until the pause is over.', canRetry: false },
  132016: { reason: 'WhatsApp switched off this approved message. Choose another one.', canRetry: false },
};
/**
 * For advertising the same code 131063 means something else: it went to the address for advertising, and the company has
 * not accepted Meta's terms for that. Waiting does not help then.
 */
export const wantsAdTerms = (code: number | undefined, category: ApprovedCategory | null | undefined): boolean =>
  code === 131063 && category === ApprovedCategory.MARKETING;
export const AD_TERMS = {
  reason: 'Meta sends advertising from this number only after an admin accepts its terms for advertising in WhatsApp Manager.',
  canRetry: true,
};
export const isOutOfDate = (code: number | undefined): boolean => code !== undefined && code in NOT_AS_WE_THINK;

/** Reasons for the Cloud API error codes people actually meet. Others get a general sentence. */
const CLOUD_REASONS: Record<number, { reason: string; canRetry: boolean }> = {
  131026: { reason: 'WhatsApp could not deliver this. The number may not use WhatsApp.', canRetry: true },
  131049: AD_NOT_NOW,
  131066: AD_NOT_NOW, // the same from March 2027 on
  130472: { reason: 'WhatsApp did not deliver this advertising. It holds some back as a test.', canRetry: false },
  131050: { reason: 'This customer has turned off advertising from you.', canRetry: false },
  131051: { reason: 'WhatsApp does not support this kind of message.', canRetry: false },
  131052: { reason: 'WhatsApp could not read this file.', canRetry: true },
  131053: { reason: 'WhatsApp could not accept this file.', canRetry: true },
  [PAYMENT_MISSING]: {
    // Who can add one, and where, stands above the reply box.
    reason: 'Meta has no payment method that works for this number.',
    canRetry: true,
  },
  ...NOT_AS_WE_THINK,
  131064: {
    reason: 'WhatsApp takes no more of these messages today, because messages of this account counted as the wrong kind.',
    canRetry: true,
  },
  132000: BAD_BLANKS,
  132005: { reason: 'With what you filled in, this message is too long for WhatsApp.', canRetry: false },
  132012: BAD_BLANKS,
  132018: BAD_BLANKS,
  131031: { reason: 'WhatsApp has locked this business account.', canRetry: true },
  368: { reason: 'WhatsApp has temporarily restricted this number.', canRetry: true },
  [TOKEN_REFUSED]: { reason: 'The connection to this number has expired. An admin needs to renew it.', canRetry: true },
};
/** Our app asks Meta too much, for all accounts together. */
export const APP_LIMIT = 4;
/** Meta sends some of these with status 400. */
export const RATE_LIMITS = new Set([APP_LIMIT, 80007, 130429, 131048, 131056]);
const TOO_FAST = 'Too many messages were sent in a short time. Wait a minute, then try again.';

/** The same request can work a moment later. Any other refusal is for good, as long as nobody changes something. */
export const isPassing = (reason: string): boolean => [OUTCOME_UNKNOWN, UNREACHABLE, TOO_FAST].includes(reason);

/** Explain a Cloud API error, from a refused request or a later "failed" status event. */
export function explainCloudError(
  code: number | undefined,
  onPhoneApp = false,
): { reason: string; canRetry: boolean } {
  if (isTooLate(code)) return { reason: tooLateReason(onPhoneApp), canRetry: false };
  if (code !== undefined && RATE_LIMITS.has(code)) return { reason: TOO_FAST, canRetry: true };
  return (code !== undefined && CLOUD_REASONS[code]) || { reason: REFUSED, canRetry: true };
}

/** What we read of an error from Meta. `fbtrace_id` lets Meta's support find the request. */
export interface CloudError {
  code?: unknown;
  error_subcode?: unknown;
  fbtrace_id?: unknown;
}

/**
 * A refused request for the logs: the status, the provider's error codes and Meta's trace id. Never the
 * provider's own text, which can repeat a phone number or a message.
 */
export function describeError(status: number, error: CloudError | null | undefined): { log: string; code?: number } {
  const [code, subcode] = [error?.code, error?.error_subcode].map((c) => (typeof c === 'number' ? c : undefined));
  const trace = error?.fbtrace_id;
  // Meta's are letters, digits, - and _. All digits could be a phone number.
  const isTrace = typeof trace === 'string' && /^(?!\d+$)[\w-]{1,64}$/.test(trace);
  return { log: `status ${status}, code ${code ?? '-'}/${subcode ?? '-'}${isTrace ? `, trace ${trace}` : ''}`, code };
}

/** The same for an answer that was not read yet. */
export function describeRefusal(status: number, body: string): { log: string; code?: number } {
  let error: CloudError | undefined;
  try {
    error = (JSON.parse(body) as { error?: typeof error } | null)?.error;
  } catch {
    /* not JSON: the status has to do */
  }
  return describeError(status, error);
}

/** Turn a non-2xx answer to a send into an error. 5xx answers do not say whether it was sent. */
export function refusedSend(provider: string, status: number, body: string): WhatsAppSendError {
  const refusal = describeRefusal(status, body);
  const log = `${provider} send failed: ${refusal.log}`;
  if (status >= 500 || status === 408) return new WhatsAppSendError(log, OUTCOME_UNKNOWN, false);
  if (status === 429) return new WhatsAppSendError(log, TOO_FAST, true);
  // Without a code it is most likely the token too. That is enough for a sentence, but not to act on.
  const likely = refusal.code ?? (status === 401 || status === 403 ? TOKEN_REFUSED : undefined);
  const { reason, canRetry } = explainCloudError(likely);
  return new WhatsAppSendError(log, reason, canRetry, refusal.code);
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
