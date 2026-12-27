import { ApprovedWarning, type ApprovedAccount } from '@prisma/client';
import type { MetaWebhookValue } from 'src/whatsapp/whatsapp.types';

/**
 * What Meta does to an account whose ordinary messages were really advertising: a warning, then only some of them
 * a day, then all of them count as advertising.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization
 */

type Row = Pick<ApprovedAccount, 'warning' | 'warnedAt' | 'warnedUntil'>;

/** A warning by itself has no end. After this long nobody needs to read it every day. */
const SHOWN_MS = 30 * 24 * 60 * 60_000;

const LIFTED: Record<string, ApprovedWarning | undefined> = {
  UTILITY_TEMPLATE_ABUSE_UNBAN: ApprovedWarning.SUSPENDED,
  UTILITY_TEMPLATE_ABUSE_RATE_LIMIT_RECOVERY: ApprovedWarning.LIMITED,
};

/** What people should know now, or null. */
export function activeWarning({ warning, warnedAt, warnedUntil }: Row, now: Date): { kind: ApprovedWarning; at: Date; until: Date | null } | null {
  if (!warning || !warnedAt) return null;
  const end = warnedUntil ?? (warning === ApprovedWarning.WARNED ? new Date(warnedAt.getTime() + SHOWN_MS) : null);
  return end && end <= now ? null : { kind: warning, at: warnedAt, until: warnedUntil };
}

/** After an `account_update` event, or null when it is about something else, out of date or no news. */
export function afterAccountEvent(before: Row, value: MetaWebhookValue, at: Date): Row | null {
  const type = value.violation_info?.violation_type ?? '';
  if (value.event !== 'ACCOUNT_RESTRICTION' || !type.startsWith('UTILITY_TEMPLATE_ABUSE')) return null;
  if (before.warnedAt && at <= before.warnedAt) return null;
  const lifted = LIFTED[type];
  if (lifted) return before.warning === lifted ? { warning: null, warnedAt: at, warnedUntil: null } : null;
  const given = Array.isArray(value.restriction_info) ? value.restriction_info : [];
  const kinds = given.map((r) => r?.restriction_type);
  const kind = kinds.includes('RESTRICTED_UTILITY_TEMPLATES') ? ApprovedWarning.SUSPENDED
    : kinds.includes('RATE_LIMITED_UTILITY_TEMPLATE_MESSAGING') || type.endsWith('_RATE_LIMIT') ? ApprovedWarning.LIMITED
    : ApprovedWarning.WARNED;
  // The weaker one says nothing new while a stronger one is in force.
  const now = activeWarning(before, at);
  if (now && RANK[kind] < RANK[now.kind]) return null;
  const ends = given.map((r) => Number(r?.expiration)).filter((s) => s > 0);
  return { warning: kind, warnedAt: at, warnedUntil: ends.length > 0 ? new Date(Math.max(...ends) * 1000) : null };
}
const RANK: Record<ApprovedWarning, number> = { WARNED: 0, LIMITED: 1, SUSPENDED: 2 };
