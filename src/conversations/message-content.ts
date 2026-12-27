/**
 * Reads places, contact cards, tapped buttons and reactions from a message as the provider sent it.
 * Because that is kept with every message, older ones are readable too. Customers decide what is in
 * there, so nothing is passed on without checking its type and length.
 */

export interface SharedLocation {
  latitude: number;
  longitude: number;
  name: string | null;
  address: string | null;
}

export interface SharedContact {
  name: string | null;
  phones: string[];
  /**
   * contact_request: a customer shared their own number, by pressing a button that asked for it.
   * other: shared in the chat. Null when it is not known.
   */
  origin: 'contact_request' | 'other' | null;
}

const MAX_TEXT = 1000;
const MAX_NAME = 200;
const MAX_PHONE = 40;
/** WhatsApp itself allows 257 cards in one message. */
const MAX_CONTACTS = 257;
const MAX_PHONES = 20;
const MAX_VCARD = 200_000;

/** The provider's own message object: the payload itself, or nested in a gateway event envelope. */
export function providerMessage(metadata: unknown): Record<string, unknown> {
  const root = asRecord(metadata);
  if (!root) return {};
  return asRecord(root.data) ?? asRecord(root.message) ?? root;
}

/** Meta reports in the customer's name that their number changed. They wrote nothing, so it is no reason to answer. */
export const isMetaNotice = (metadata: unknown): boolean => asRecord(metadata)?.type === 'system';

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One line of text without characters that are invisible or turn the reading direction around. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value
    .slice(0, max * 4)
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  return Array.from(clean).slice(0, max).join('') || null;
}

/** Null when there is no usable position, for example outside the globe. */
export function locationOf(metadata: unknown): SharedLocation | null {
  const place = asRecord(providerMessage(metadata).location);
  const { latitude, longitude } = place ?? {};
  if (!place || !isWithin(latitude, 90) || !isWithin(longitude, 180)) return null;
  return {
    latitude,
    longitude,
    name: line(place.name, MAX_NAME),
    address: line(place.address, MAX_TEXT),
  };
}

const isWithin = (value: unknown, limit: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;

/** `text` is where a gateway puts a contact file. */
export function contactsOf(metadata: unknown, text?: string | null): SharedContact[] {
  const raw = providerMessage(metadata);
  if (raw.type === 'contacts' && Array.isArray(raw.contacts)) {
    return raw.contacts.slice(0, MAX_CONTACTS).flatMap((c) => {
      const contact = asRecord(c);
      const name = asRecord(contact?.name);
      const phones = Array.isArray(contact?.phones) ? contact.phones : [];
      const parts = [line(name?.first_name, MAX_NAME), line(name?.last_name, MAX_NAME)].filter(Boolean).join(' ');
      const file = typeof contact?.vcard === 'string' ? contact.vcard : '';
      return card(
        name?.formatted_name ?? (parts || readContactFile(file)[0]?.name),
        phones.map((p) => asRecord(p)?.phone ?? asRecord(p)?.wa_id),
        contact?.origin,
      );
    });
  }
  return text?.startsWith('BEGIN:VCARD') ? readContactFile(text) : [];
}

function card(name: unknown, phones: unknown[], origin?: unknown): SharedContact[] {
  const readable = phones.slice(0, MAX_PHONES).map(phoneOf).filter((p): p is string => !!p);
  const shown = line(name, MAX_NAME);
  const isOwnNumber = !!phoneOf(shown) && readable.some((p) => digits(p) === digits(shown!));
  const contact: SharedContact = {
    name: isOwnNumber ? null : shown, // the number is shown anyway
    phones: [...new Set(readable)],
    origin: origin === 'contact_request' || origin === 'other' ? origin : null,
  };
  return contact.name || contact.phones.length > 0 ? [contact] : [];
}

const digits = (phone: string): string => phone.replace(/\D/g, '');

/** A number as somebody wrote it, such as "+44 (0)20 7946 0000 ext. 12". Null when it is something else. */
function phoneOf(value: unknown): string | null {
  const phone = line(value, MAX_PHONE);
  return phone && /^[+\d(*#][\d\s()+.\-/*#,;xet]*$/i.test(phone) && digits(phone).length >= 3 ? phone : null;
}

/** vCard 3.0 and 4.0, as far as WhatsApp uses them. */
function readContactFile(file: string): SharedContact[] {
  const unfolded = file.slice(0, MAX_VCARD).replace(/\r?\n[ \t]/g, '');
  return unfolded
    .split('BEGIN:VCARD')
    .slice(1, MAX_CONTACTS + 1)
    .flatMap((lines) => {
      let name: string | undefined;
      const phones: string[] = [];
      for (const entry of lines.split(/\r?\n/)) {
        const [, field, value] = /^(?:[\w-]+\.)?(FN|TEL)(?:;[^:]*)?:(.*)$/i.exec(entry) ?? [];
        if (!field) continue;
        if (field.toUpperCase() === 'FN') name ??= value.replace(/\\n/gi, ' ').replace(/\\(.)/g, '$1');
        else phones.push(value.replace(/^tel:/i, ''));
      }
      return card(name, phones);
    });
}

/** What the customer tapped: a button, or an entry of a list with the line below it. Null for any other message. */
export function tappedText(metadata: unknown): string | null {
  const raw = providerMessage(metadata);
  if (raw.type === 'button') return line(asRecord(raw.button)?.text, MAX_TEXT);
  if (raw.type !== 'interactive') return null;
  const interactive = asRecord(raw.interactive);
  const button = asRecord(interactive?.button_reply);
  if (button) return line(button.title, MAX_TEXT);
  const entry = asRecord(interactive?.list_reply);
  return [line(entry?.title, MAX_TEXT), line(entry?.description, MAX_TEXT)].filter(Boolean).join('\n') || null;
}

/** The WhatsApp id of the message that this one quotes, or whose button was tapped. */
export function quotedIdOf(metadata: unknown): string | null {
  const id = asRecord(providerMessage(metadata).context)?.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 512 ? id : null;
}

const EMOJI = /^(?=.*(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3))[\p{Emoji}\p{Emoji_Component}\u200d\ufe0f\u20e3]{1,40}$/u;

/** The emoji of a reaction, null when it was taken back, or undefined when it is not an emoji at all. */
export function reactionEmoji(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && value.length <= 64 && EMOJI.test(value) ? value : undefined;
}
