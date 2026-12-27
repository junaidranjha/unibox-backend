import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { isHidden } from 'src/conversations/hidden-number';

/**
 * WhatsApp delivers no advertising to people with a number of the United States. +1 is also Canada and others, so
 * the area code decides. Without a number, WhatsApp's id begins with the country.
 */
export function isInUnitedStates(contact: { waId: string }, customerUserId: string | null): boolean {
  const country = isHidden(contact) ? undefined : parsePhoneNumberFromString(`+${contact.waId}`)?.country;
  return country ? country === 'US' : !!customerUserId?.startsWith('US.');
}
