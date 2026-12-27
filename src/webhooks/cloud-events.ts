import { MessageType, PhoneAppEventKind, WhatsAppProvider } from '@prisma/client';
import { locationOf, reactionEmoji, tappedText } from 'src/conversations/message-content';
import { cleanFileName } from 'src/media/stored-filename';
import type { WebhookEventData, WebhookSource } from 'src/queues/queue.constants';
import type { MetaMessage, MetaMessageContent, MetaWebhookPayload, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';

/** How we read events in Meta's format, which 360dialog shares. */

export interface CloudChange {
  field: string;
  value: MetaWebhookValue;
  entryId: string;
  time?: number; // unix seconds
}

/**
 * Changes that must not hold up live messages: one event can hold thousands of older messages, and about
 * others we have to ask Meta first. Each kind waits in its own queue.
 */
const KINDS: Record<string, PhoneAppEventKind> = {
  history: PhoneAppEventKind.HISTORY,
  smb_app_state_sync: PhoneAppEventKind.CONTACTS,
  account_update: PhoneAppEventKind.ACCOUNT,
  message_template_status_update: PhoneAppEventKind.ACCOUNT,
  template_category_update: PhoneAppEventKind.ACCOUNT,
  business_capability_update: PhoneAppEventKind.ACCOUNT,
};

/** Every change in an event. Null when it is not something we know. */
export function cloudChanges(payload: unknown): CloudChange[] | null {
  const { object, entry } = (payload ?? {}) as Partial<MetaWebhookPayload>;
  if (object === 'whatsapp_business_account') {
    return listOf(entry).flatMap((e) =>
      listOf(e?.changes).map((c) => ({ field: c?.field, value: c?.value ?? {}, entryId: e.id, time: e.time })),
    );
  }
  // Meta's example of a customer who declined to share older chats has no envelope around it.
  const value = (payload ?? {}) as MetaWebhookValue;
  return object === undefined && Array.isArray(value.history) && value.metadata
    ? [{ field: 'history', value, entryId: '' }]
    : null;
}

/** Split an event by kind. Without a kind it is live, such as a new message. */
export function splitByKind(data: WebhookEventData): { data: WebhookEventData; kind?: PhoneAppEventKind }[] {
  if (data.kind === 'unofficial') return [{ data }];
  const { entry, object } = (data.payload ?? {}) as Partial<MetaWebhookPayload>;
  if (object === undefined) return [{ data, kind: cloudChanges(data.payload) ? PhoneAppEventKind.HISTORY : undefined }];
  const kinds = new Set(listOf(entry).flatMap((e) => listOf(e?.changes).map(kindOf)));
  if (kinds.size < 2) return [{ data, kind: [...kinds][0] }];
  return [...kinds].map((kind) => ({ kind, data: keepChanges(data, (c) => kindOf(c) === kind) }));
}

/** The part of an event that is about some phone number ids. */
export function onlyNumbers(data: WebhookEventData, ids: string[]): WebhookEventData {
  if (data.kind === 'unofficial' || (data.payload as Partial<MetaWebhookPayload>).object === undefined) return data;
  return keepChanges(data, (c) => ids.includes(c?.value?.metadata?.phone_number_id ?? ''));
}

type RawChange = { field?: string; value?: MetaWebhookValue } | null;

function keepChanges(data: WebhookEventData, keep: (change: RawChange) => boolean): WebhookEventData {
  const payload = data.payload as Partial<MetaWebhookPayload>;
  const entry = listOf(payload.entry).map((e) => ({ ...e, changes: listOf(e?.changes).filter(keep) }));
  return { ...data, payload: { ...payload, entry: entry.filter((e) => e.changes.length > 0) } } as WebhookEventData;
}

const kindOf = (change: RawChange): PhoneAppEventKind | undefined => KINDS[change?.field ?? ''];

/** Phone number ids an event is about. */
export const phoneNumberIds = (changes: CloudChange[]): string[] => [
  ...new Set(changes.map((c) => c.value.metadata?.phone_number_id).filter((id) => typeof id === 'string' && !!id)),
] as string[];

/** Providers a request authenticated on the shared Meta / 360dialog route may act for. */
export function cloudProviders(source: WebhookSource | undefined): WhatsAppProvider[] {
  switch (source) {
    case 'META':
      return [WhatsAppProvider.META];
    case 'THREESIXTYDIALOG':
      return [WhatsAppProvider.THREESIXTYDIALOG];
    default:
      return [WhatsAppProvider.META, WhatsAppProvider.THREESIXTYDIALOG];
  }
}

export const digitsOf = (phone: string | undefined): string => String(phone ?? '').replace(/\D/g, '');

export const listOf = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

/** What we store of a message, and where its file is. */
export function extractContent(msg: MetaMessageContent & { type: string }): {
  type: MessageType;
  text?: string;
  fileName?: string;
  remoteFile?: { mediaId: string };
} {
  const from = (media: { id: string } | undefined): { remoteFile?: { mediaId: string } } =>
    media?.id ? { remoteFile: { mediaId: media.id } } : {};
  switch (msg.type) {
    case 'text':
      return { type: MessageType.TEXT, text: msg.text?.body };
    case 'image':
      return { type: MessageType.IMAGE, text: msg.image?.caption, ...from(msg.image) };
    case 'video':
      return { type: MessageType.VIDEO, text: msg.video?.caption, ...from(msg.video) };
    case 'audio':
      return { type: MessageType.AUDIO, ...from(msg.audio) };
    case 'document':
      return {
        type: MessageType.DOCUMENT,
        text: msg.document?.caption,
        fileName: cleanFileName(msg.document?.filename),
        ...from(msg.document),
      };
    case 'location':
      return { type: MessageType.LOCATION, text: placeName(msg) };
    case 'button':
    case 'interactive': {
      // The customer tapped it instead of typing the words, so it is a text like any other.
      const text = tappedText(msg);
      return text ? { type: MessageType.TEXT, text } : { type: MessageType.SYSTEM };
    }
    default:
      return { type: MessageType.SYSTEM };
  }
}

/** So that places can be found by searching. */
function placeName(msg: MetaMessageContent): string | undefined {
  const place = locationOf(msg);
  return place?.name ?? place?.address ?? undefined;
}

/**
 * Null when it is malformed: no message, no time, or something else than an emoji. A time after the event
 * came here is wrong, and would block every later reaction to that message, so it counts as that moment.
 */
export function reactionOf(msg: MetaMessage, receivedAt: Date): { messageId: string; emoji: string | null; at: Date } | null {
  const messageId = msg.reaction?.message_id;
  const emoji = reactionEmoji(msg.reaction?.emoji);
  const at = new Date(Math.min(Number(msg.timestamp), Math.floor(receivedAt.getTime() / 1000)) * 1000);
  if (!messageId || typeof messageId !== 'string' || emoji === undefined || !(at.getTime() > 0)) return null;
  return { messageId, emoji, at };
}

/** Null when the customer has none. Meta sends it with every message of somebody who does. */
export const usernameOf = (profile: { username?: string } | undefined): string | null =>
  (typeof profile?.username === 'string' && profile.username.trim().slice(0, 100)) || null;

/**
 * The customer's own number, out of the answer to our request for it. Meta: "contact_request — The user shared
 * their contact information by tapping a REQUEST_CONTACT_INFO button". Any other card can be somebody else's.
 */
export function sharedNumber(message: unknown): string | undefined {
  const { type, contacts } = (message ?? {}) as Partial<MetaMessage>;
  const [card, ...others] = listOf(contacts);
  if (type !== 'contacts' || card?.origin !== 'contact_request' || others.length > 0) return undefined;
  const [phone, ...more] = listOf(card.phones);
  return more.length ? undefined : digitsOf(phone?.wa_id) || digitsOf(phone?.phone) || undefined;
}
