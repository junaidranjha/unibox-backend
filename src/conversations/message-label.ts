import { MessageType } from '@prisma/client';
import { asRecord, providerMessage, reactionEmoji, tappedText } from './message-content';

/**
 * Plain-language names for messages that have no text to show, such as calls and stickers. Used for
 * both the chat list preview and the message itself, so the two always agree.
 */

const PREVIEW_LENGTH = 160;

/** WhatsApp gives some messages to the phone only, such as the first one from a new customer. */
const ONLY_ON_PHONE = 'Open WhatsApp Business on the phone to see this message';
const ONLY_ON_PHONE_ERROR = 131060;
const FORM_ANSWER = 'Answered a form';

/** What a deleted message is stored as, so its content is really gone. */
export const DELETED_MESSAGE = { type: 'revoked' };

export const isDeleted = (type: MessageType, metadata: unknown): boolean =>
  type === MessageType.SYSTEM && providerMessage(metadata).type === DELETED_MESSAGE.type;

/** An older photo or file. Meta sends the newer ones separately (see HistoryProcessor). */
export const isMediaPlaceholder = (metadata: unknown): boolean =>
  providerMessage(metadata).type === 'media_placeholder';

const hasError = (raw: Record<string, unknown>, code: number): boolean =>
  Array.isArray(raw.errors) && raw.errors.some((e) => asRecord(e)?.code === code);

function callLabel(call: Record<string, unknown> | undefined): string {
  const kind = call?.video === true ? 'video call' : 'voice call';
  return call?.missed === true ? `Missed ${kind}` : kind[0].toUpperCase() + kind.slice(1);
}

/** Reactions were once stored as messages of their own. New ones belong to the message they are about. */
function reactionLabel(value: unknown): string {
  const emoji = reactionEmoji(value);
  return emoji ? `Reacted ${emoji}` : 'Took back a reaction';
}

/** Null for text messages, which need no label. */
export function messageLabel(type: MessageType, metadata: unknown): string | null {
  const raw = providerMessage(metadata);
  switch (type) {
    case MessageType.TEXT:
      return null;
    case MessageType.IMAGE:
      return 'Photo';
    case MessageType.VIDEO:
      return 'Video';
    case MessageType.AUDIO:
      return raw.type === 'voice' || asRecord(raw.audio)?.voice === true ? 'Voice message' : 'Audio';
    case MessageType.DOCUMENT:
      return 'Document';
    case MessageType.LOCATION:
      return 'Location';
  }
  switch (raw.type) {
    case 'call':
      return callLabel(asRecord(raw.call));
    case 'sticker':
      return 'Sticker';
    case 'contact': // OpenWA
    case 'contacts': // Meta
      return 'Contact card';
    case 'button':
    case 'interactive':
      return tappedText(metadata) ?? FORM_ANSWER;
    case 'reaction':
      return reactionLabel(asRecord(raw.reaction)?.emoji);
    case 'revoked':
      return 'This message was deleted';
    case 'masked': // withheld from linked devices, e.g. one-time passcodes
      return 'Open WhatsApp on your phone to see this message';
    case 'media_placeholder':
      return 'Photo or file. Open WhatsApp Business on the phone to see it';
    default:
      return hasError(raw, ONLY_ON_PHONE_ERROR) ? ONLY_ON_PHONE : 'Unsupported message';
  }
}

/**
 * It reached us long after the customer wrote it, for example because our server or WhatsApp was down. Then the
 * chat is unread and waits since that time, but nothing makes a noise or answers by itself.
 */
export const cameLate = (writtenAt: Date, now = new Date()): boolean => now.getTime() - writtenAt.getTime() > 5 * 60_000;

/** Whether a customer's message normally needs an answer: not finished calls or deleted messages. */
export function expectsReply(type: MessageType, metadata: unknown): boolean {
  if (type !== MessageType.SYSTEM) return true;
  // A placeholder is a photo, file or voice message that follows in a later event.
  if (tappedText(metadata) || isMediaPlaceholder(metadata)) return true;
  const label = messageLabel(type, metadata) ?? '';
  return label.startsWith('Missed') || ['Sticker', 'Contact card', FORM_ANSWER, ONLY_ON_PHONE].includes(label);
}

/** The text a person should see. Gateways also put contact files and thumbnails in the body. */
export function readableText(type: MessageType, text: string | null | undefined): string | null {
  if (!text) return null;
  if (type === MessageType.TEXT) return text;
  const isContactFile = text.startsWith('BEGIN:VCARD');
  const isEncodedData = /^[A-Za-z0-9+/=\s]{100,}$/.test(text) && !/\s[^\s]{1,40}\s/.test(text);
  return isContactFile || isEncodedData ? null : text;
}

const CAPTIONED = new Set<MessageType>([MessageType.IMAGE, MessageType.VIDEO, MessageType.DOCUMENT]);

/** One line for the chat list, e.g. "Photo: the blue one". */
export function previewOf(
  type: MessageType,
  text?: string | null,
  metadata?: unknown,
): string {
  const readable = readableText(type, text);
  const label = messageLabel(type, metadata);
  const preview =
    readable && CAPTIONED.has(type) ? `${label}: ${readable}` : type === MessageType.LOCATION ? label : readable ?? label;
  return (preview ?? '').slice(0, PREVIEW_LENGTH);
}
