import type {
  AddressNow,
  DownloadedMedia,
  MediaKind,
  SendMediaRequest,
  SendReactionRequest,
  SendTemplateRequest,
  SendTextRequest,
  SendTextResponse,
} from '../whatsapp.types';
import {
  describeRefusal,
  explainCloudError,
  failedRequest,
  refusedSend,
  TOKEN_REFUSED,
  WhatsAppSendError,
} from '../send-error';

/** Calls that Meta and 360dialog share: 360dialog passes Meta's own Cloud API through. */

const SEND_TIMEOUT_MS = 20_000;
const FILE_TIMEOUT_MS = 60_000;
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

export interface CloudEndpoint {
  name: string;
  messagesUrl: string;
  mediaUrl: string;
  headers: Record<string, string>;
  /** "If the plus sign is omitted, your business phone number's country calling code is prepended": somebody else gets it. */
  wantsPlus?: boolean;
}

const withPlus = (phone: string): string => (/^\d+$/.test(phone) ? `+${phone}` : phone);

export function sendCloudText(endpoint: CloudEndpoint, req: SendTextRequest): Promise<SendTextResponse> {
  return postMessage(endpoint, req.to, {
    ...quote(req.replyTo),
    type: 'text',
    text: { preview_url: false, body: req.body },
  });
}

/** Shows the earlier message above this one. WhatsApp leaves it out when that is older than about 30 days. */
const quote = (messageId: string | undefined) => (messageId ? { context: { message_id: messageId } } : {});

/** Meta checks the message only afterwards: a refusal comes as a "failed" status with this answer's id. */
export function sendCloudReaction(endpoint: CloudEndpoint, req: SendReactionRequest): Promise<SendTextResponse> {
  return postMessage(endpoint, req.to, {
    recipient_type: 'individual',
    type: 'reaction',
    reaction: { message_id: req.messageId, emoji: req.emoji ?? '' },
  });
}

/** WhatsApp adds a button of its own, in the customer's language. Tapping it shares their phone number. */
export function sendCloudNumberRequest(endpoint: CloudEndpoint, req: SendTextRequest): Promise<SendTextResponse> {
  return postMessage(endpoint, req.to, {
    recipient_type: 'individual',
    ...quote(req.replyTo),
    type: 'interactive',
    interactive: { type: 'request_contact_info', body: { text: req.body }, action: { name: 'request_contact_info' } },
  });
}

export function sendCloudTemplate(endpoint: CloudEndpoint, req: SendTemplateRequest): Promise<SendTextResponse> {
  const parameters = req.values.map((text) => ({ type: 'text', text }));
  return postMessage(endpoint, req.to, {
    recipient_type: 'individual',
    type: 'template',
    template: {
      name: req.name,
      language: { code: req.language },
      ...(parameters.length > 0 && { components: [{ type: 'body', parameters }] }),
    },
  });
}

export async function sendCloudMedia(
  endpoint: CloudEndpoint,
  req: SendMediaRequest,
): Promise<SendTextResponse> {
  const id = await upload(endpoint, req);
  return postMessage(endpoint, req.to, {
    ...quote(req.replyTo),
    type: req.kind,
    [req.kind]: {
      id,
      ...(req.caption && takesCaption(req.kind) ? { caption: req.caption } : {}),
      ...(req.kind === 'document' && req.fileName ? { filename: req.fileName } : {}),
    },
  });
}

const takesCaption = (kind: MediaKind): boolean => kind !== 'audio';

/** Nothing reaches the customer at this step, so any failure here is safe to try again. */
async function upload(endpoint: CloudEndpoint, req: SendMediaRequest): Promise<string> {
  const failed = (detail: string, code?: number): WhatsAppSendError =>
    new WhatsAppSendError(
      `${endpoint.name} media upload failed: ${detail}`,
      code === TOKEN_REFUSED ? explainCloudError(code).reason : 'The file could not be uploaded to WhatsApp.',
      true,
      code,
    );
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', req.mimeType);
  form.append('file', new Blob([new Uint8Array(req.data)], { type: req.mimeType }), req.fileName ?? 'file');
  let res: Response;
  try {
    res = await fetch(endpoint.mediaUrl, {
      method: 'POST',
      headers: endpoint.headers,
      body: form,
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  } catch (err) {
    throw failed((err as Error).message);
  }
  const body = await res.text();
  if (!res.ok) {
    const { log, code } = describeRefusal(res.status, body);
    throw failed(log, code);
  }
  try {
    const { id } = JSON.parse(body) as { id?: string };
    if (id) return id;
  } catch {
    /* handled below */
  }
  throw failed('no media id in the answer');
}

async function postMessage(
  endpoint: CloudEndpoint,
  to: AddressNow,
  message: Record<string, unknown>,
): Promise<SendTextResponse> {
  const address = typeof to === 'function' ? await to() : to;
  const recipient = typeof address !== 'string' ? { recipient: address.userId } : { to: endpoint.wantsPlus ? withPlus(address) : address };
  let res: Response;
  let body: string;
  try {
    res = await fetch(endpoint.messagesUrl, {
      method: 'POST',
      headers: { ...endpoint.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...recipient, ...message }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    body = await res.text();
  } catch (err) {
    throw failedRequest(endpoint.name, err);
  }
  if (!res.ok) throw refusedSend(endpoint.name, res.status, body);
  let id: string | undefined;
  let waId: string | undefined;
  try {
    const answer = JSON.parse(body) as { messages?: Array<{ id?: string }>; contacts?: Array<{ wa_id?: string }> };
    id = answer.messages?.[0]?.id;
    waId = answer.contacts?.[0]?.wa_id;
  } catch {
    /* handled below */
  }
  if (!id) throw failedRequest(endpoint.name, new Error('accepted without a message id'));
  return { waMessageId: id, ...(waId && { waId }) };
}

/** Fetch a file with a size limit. Follows no redirects, so our token goes nowhere unexpected. */
export async function fetchFile(
  url: string,
  headers: Record<string, string>,
  maxBytes = MAX_DOWNLOAD_BYTES,
): Promise<DownloadedMedia> {
  const res = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) throw new Error(`Media download failed (${res.status})`);
  const tooLarge = (): Error => new Error('Media download failed: file is too large');
  const announced = Number(res.headers.get('content-length')) || 0;
  if (announced > maxBytes) {
    await res.body.cancel();
    throw tooLarge();
  }
  // With the size known, fill one buffer: joining pieces at the end would need the memory twice.
  let data = Buffer.allocUnsafe(announced || 64 * 1024);
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const end = size + chunk.byteLength;
    if (end > maxBytes) throw tooLarge();
    if (end > data.length) {
      const bigger = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(end, data.length * 2)));
      data.copy(bigger, 0, 0, size);
      data = bigger;
    }
    data.set(chunk, size);
    size = end;
  }
  return {
    data: data.subarray(0, size),
    mimeType: res.headers.get('content-type') ?? 'application/octet-stream',
  };
}

/** Look up a media id. Ids come from webhooks, so check their form before putting one in a URL. */
export async function lookUpMedia(
  baseUrl: string,
  mediaId: string,
  headers: Record<string, string>,
): Promise<{ url: URL; mimeType?: string }> {
  if (!/^\w{1,64}$/.test(mediaId)) throw new Error('Media lookup failed: malformed media id');
  const res = await fetch(`${baseUrl}/${mediaId}`, { headers, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Media lookup failed (${res.status})`);
  const { url, mime_type } = (await res.json()) as { url?: string; mime_type?: string };
  if (!url) throw new Error('Media lookup failed: no url');
  return { url: new URL(url), mimeType: mime_type };
}
