import { clientNetwork } from 'src/common/rate-limit/client-ip';
import type { Limit } from 'src/common/rate-limit/rate-limit.service';

const MINUTE = 60_000;

/** How long a place where someone signed in stays known. */
export const KNOWN_PLACE_MS = 30 * 24 * 60 * MINUTE;

/** One person on one network. */
export const placeOf = (email: string, ip: string): string => `${email} ${clientNetwork(ip).near}`;

/** The same limit for a wider IPv6 range, higher because it can hold several customers. */
const wider = (name: string, wide: string | undefined, max: number, windowMs: number): Limit[] =>
  wide ? [{ name: `${name}-wide`, key: wide, max, windowMs }] : [];

/**
 * Wrong passwords, the strictest limit first. The last one stops guessing one account from many
 * places. It does not count where the person signed in before, or strangers could lock them out.
 */
export const passwordLimits = (email: string, ip: string, knownPlace: boolean): Limit[] => {
  const { near, wide } = clientNetwork(ip);
  return [
    { name: 'password', key: placeOf(email, ip), max: 10, windowMs: 15 * MINUTE },
    { name: 'password-network', key: near, max: 50, windowMs: 15 * MINUTE },
    ...wider('password-network', wide, 200, 15 * MINUTE),
    ...(knownPlace ? [] : [{ name: 'password-account', key: email, max: 100, windowMs: 60 * MINUTE }]),
  ];
};

/** New workspaces. */
export const signupLimits = (ip: string): Limit[] => {
  const { near, wide } = clientNetwork(ip);
  return [
    { name: 'signup', key: near, max: 20, windowMs: 60 * MINUTE },
    ...wider('signup', wide, 100, 60 * MINUTE),
  ];
};

/** Requests for a "forgot password" mail, so nobody's inbox can be flooded. */
export const resetMailLimits = (email: string, ip: string): Limit[] => {
  const { near, wide } = clientNetwork(ip);
  return [
    { name: 'reset-network', key: near, max: 20, windowMs: 60 * MINUTE },
    ...wider('reset-network', wide, 100, 60 * MINUTE),
    {
      name: 'reset',
      key: email,
      max: 3,
      windowMs: 60 * MINUTE,
      message: (wait) =>
        `We were already asked for 3 links for this address. Use the newest one, or wait ${wait}.`,
    },
  ];
};

/** Links to confirm an address, which may be somebody else's. */
export const confirmMailLimits = (userId: string): Limit[] => [
  {
    name: 'confirm-mail',
    key: userId,
    max: 3,
    windowMs: 60 * MINUTE,
    message: (wait) => `You already asked for 3 links. Use the newest one, or wait ${wait}.`,
  },
];

/** Every public auth route together. Generous, because an office shares one address. */
export const publicAuthLimits = (ip: string): Limit[] => [
  { name: 'auth', key: clientNetwork(ip).near, max: 300, windowMs: 5 * MINUTE },
];
