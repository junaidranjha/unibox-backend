import { randomBytes } from 'node:crypto';

/**
 * How a text with blanks such as [First name] becomes a template of Meta, and what Meta refuses for certain.
 * The frontend says the same while somebody types (lib/approved-text.ts there), so change both.
 */

/** The languages people can choose, as Meta writes them. */
export const LANGUAGES = ['en', 'de', 'fr', 'es', 'ar', 'ur'];
const LONGEST = 1024;
const BLANK = /\[([^[\]\n]{1,40})\]/g;

/** The names of the blanks, each once, in the order they appear. */
export const blanksOf = (text: string): string[] => [...new Set(namesIn(text))];
const namesIn = (text: string): string[] => [...text.matchAll(BLANK)].map((m) => m[1].trim());

/** Meta numbers its blanks. The same blank twice gets two numbers with the same example. */
export function toTemplate(text: string, examples: Record<string, string>): { text: string; examples: string[] } {
  let i = 0;
  return { text: text.replace(BLANK, () => `{{${++i}}}`), examples: namesIn(text).map((name) => examples[name]) };
}

/** What goes into the blanks, by their names. Meta takes no line breaks, tabs or many spaces there. */
export function cleanValues(text: string, given: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    blanksOf(text).map((blank) => {
      const value = Object.hasOwn(given, blank) ? given[blank] : '';
      return [blank, typeof value === 'string' ? value.replace(/[\s\0]+/g, ' ').trim() : ''];
    }),
  );
}

/** The text that the customer gets. */
export const filledIn = (text: string, values: Record<string, string>): string =>
  text.replace(BLANK, (_, name: string) => values[name.trim()] ?? '');

/** The same for Meta, which wants one for each place. */
export const inOrder = (text: string, values: Record<string, string>): string[] => namesIn(text).map((name) => values[name] ?? '');

/** Two texts that Meta counts as the same: how the blanks are called makes no difference to it. */
export const sameWords = (a: string, b: string): boolean => words(a) === words(b);
const words = (text: string): string => text.replace(BLANK, '#').replace(/\s+/g, ' ').trim().toLowerCase();

/** What is wrong with a text, in words for the person who wrote it. */
export function problemWith(text: string): string | null {
  if (!text) return 'Write the message.';
  if (/\{\{|\}\}/.test(text)) return 'WhatsApp keeps {{ and }} for itself. Write a blank like this: [Date].';
  if (/\[\s*\]/.test(text) || /[[\]]/.test(text.replace(BLANK, ''))) {
    return 'A blank needs a name between [ and ], such as [Date].';
  }
  if (/^\[/.test(text)) {
    return 'WhatsApp refuses a message that starts with a blank. Put a word before it, such as “Hello”.';
  }
  if (/\][\s.,!?:;…]*$/.test(text)) {
    return 'WhatsApp refuses a message that ends with a blank. Add a few words after it.';
  }
  if (/\][\s.,;:/-]*\[/.test(text)) {
    return 'WhatsApp refuses two blanks side by side. Put a word between them, or make them one blank.';
  }
  const over = Math.max(text.length, toTemplate(text, {}).text.length) - LONGEST;
  return over > 0 ? `${over} characters too many for an approved message.` : null;
}

/** The name at Meta: only a-z, 0-9 and _, and never used before, because Meta blocks deleted names for 30 days. */
export function templateName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return `${slug || 'message'}_${randomBytes(4).toString('hex')}`;
}

/** The messages every Meta account starts with. They wait until an owner or admin has read and sent them. */
export function preparedMessages(company: string) {
  const us = company.replace(/[[\]{}]/g, '').replace(/\s+/g, ' ').trim();
  const from = us ? `, this is [Your name] from ${us}.` : ', this is [Your name].';
  const people = { 'First name': 'Anna', 'Your name': 'Olivia' };
  return [
    {
      purpose: 'ASKED_US',
      name: 'They asked us to write',
      text: `Hello [First name]${from} You asked us to write to you here about [Topic]. Is now a good time?`,
      examples: { ...people, Topic: 'your booking' },
    },
    {
      purpose: 'FIRST_MESSAGE',
      name: 'First message',
      text: `Hello [First name]${from} I am writing about [Topic]. May I ask you a question here?`,
      examples: { ...people, Topic: 'a booking for your team' },
    },
    {
      purpose: 'ASK_NUMBER',
      name: 'Ask for the phone number',
      text: 'Hello [First name], could you share your phone number with us? Then we can call you.',
      examples: { 'First name': 'Anna' },
    },
  ] as const;
}
