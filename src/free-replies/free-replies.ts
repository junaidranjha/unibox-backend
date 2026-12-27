import { ReplyPrice } from '@prisma/client';
import { wallClock } from 'src/common/clock';
import type { MetaPricing } from 'src/whatsapp/whatsapp.types';

/** Meta gives every number this many replies in our own words a month. */
export const FREE_REPLIES = 1000;
/** With this many left the line on the Numbers page gets darker, */
export const LOW = 200;
/** and with this many owners and admins read about it above the inbox. */
export const ENDING = 50;

/** OUT: used up, and nobody knows whether Meta has a payment method. UNKNOWN: we would only be guessing. */
export const FREE_STATES = ['FINE', 'LOW', 'ENDING', 'OUT', 'REFUSED', 'PAID', 'UNKNOWN'] as const;
export type FreeState = (typeof FREE_STATES)[number];

export interface Facts {
  /** Delivered this month as free ones. */
  free: number;
  /** Meta has charged for a reply this month, so the free ones are used up whatever we counted. */
  isCharged: boolean;
  /** This month Meta did not deliver a reply for lack of a payment method, and nothing since then says otherwise. */
  isRefused: boolean;
  hasPayment: boolean;
  isZoneKnown: boolean;
}

export function stateOf({ free, isCharged, isRefused, hasPayment, isZoneKnown }: Facts): FreeState {
  if (isRefused) return 'REFUSED'; // certain, whatever the count
  if (!isZoneKnown) return 'UNKNOWN';
  if (isCharged || free >= FREE_REPLIES) return hasPayment || isCharged ? 'PAID' : 'OUT';
  const left = FREE_REPLIES - free;
  if (hasPayment || left > LOW) return 'FINE';
  return left > ENDING ? 'LOW' : 'ENDING';
}

/**
 * What a reply in our own words cost, by the price in one of its events. Null for anything else: approved messages,
 * and answers to an advertisement, which are free without using up the 1,000.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing#free-tier-of-monthly-service-messages
 */
export function priceOf(pricing: MetaPricing | undefined): ReplyPrice | null {
  if (pricing?.category !== 'service') return null;
  if (pricing.type === 'regular') return ReplyPrice.CHARGED;
  if (pricing.type !== 'free_customer_service') return null;
  // `free_tier`, no reason, or one we do not know: counted, because we must never promise more free replies than there are.
  return pricing.subtype === 'paid_exempt' ? ReplyPrice.EXEMPT : ReplyPrice.FREE;
}

/** The month on a clock there, like "2026-12", and the moments it begins and ends. */
export function monthAt(timeZone: string | null, at: Date): { month: string; from: Date; to: Date } {
  const month = wallClock(timeZone, at).date.slice(0, 7);
  const [year, number] = month.split('-').map(Number);
  return { month, from: midnight(timeZone, year, number - 1), to: midnight(timeZone, year, number) };
}

/** The first moment of a month there. `monthIndex` 12 is January of the next year. */
function midnight(timeZone: string | null, year: number, monthIndex: number): Date {
  const wanted = Date.UTC(year, monthIndex, 1);
  let at = wanted;
  // Twice, because the clocks may change between the first guess and the answer.
  for (let i = 0; i < 2; i++) {
    const { date, time } = wallClock(timeZone, new Date(at));
    at += wanted - Date.parse(`${date}T${time}Z`);
  }
  return new Date(at);
}
