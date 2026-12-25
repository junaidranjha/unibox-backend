import { MessageType } from '@prisma/client';

/**
 * Plain-language names for messages that have no text to show, such as calls and stickers. Used for
 * both the chat list preview and the message itself, so the two always agree.
 */

const PREVIEW_LENGTH = 160;

/** The provider's own message object: the payload itself, or nested in a gateway event envelope. */
function providerMessage(metadata: unknown): Record<string, unknown> {
  const root = asRecord(metadata);
  if (!root) return {};
  return asRecord(root.data) ?? asRecord(root.message) ?? root;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function callLabel(call: Record<string, unknown> | undefined): string {
  const kind = call?.video === true ? 'video call' : 'voice call';
  return call?.missed === true ? `Missed ${kind}` : kind[0].toUpperCase() + kind.slice(1);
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
    case 'revoked':
      return 'This message was deleted';
    case 'masked': // withheld from linked devices, e.g. one-time passcodes
      return 'Open WhatsApp on your phone to see this message';
    default:
      return 'Unsupported message';
  }
}

/** Whether a customer's message normally needs an answer: not finished calls or deleted messages. */
export function expectsReply(type: MessageType, metadata: unknown): boolean {
  if (type !== MessageType.SYSTEM) return true;
  const label = messageLabel(type, metadata) ?? '';
  return label.startsWith('Missed') || label === 'Sticker' || label === 'Contact card';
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
