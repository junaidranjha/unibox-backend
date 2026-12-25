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
      return raw.type === 'voice' ? 'Voice message' : 'Audio';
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

/** The text a person should see. Gateways also put contact files and thumbnails in the body. */
export function readableText(type: MessageType, text: string | null | undefined): string | null {
  if (!text) return null;
  if (type !== MessageType.SYSTEM) return text;
  const isContactFile = text.startsWith('BEGIN:VCARD');
  const isEncodedData = /^[A-Za-z0-9+/=\s]{100,}$/.test(text) && !/\s[^\s]{1,40}\s/.test(text);
  return isContactFile || isEncodedData ? null : text;
}

export function previewOf(
  type: MessageType,
  text?: string | null,
  metadata?: unknown,
): string {
  const readable =
    type === MessageType.TEXT || type === MessageType.SYSTEM ? readableText(type, text) : null;
  return readable?.slice(0, PREVIEW_LENGTH) ?? messageLabel(type, metadata) ?? '';
}
