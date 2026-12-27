import { ApprovedCategory, ApprovedPurpose, ApprovedStatus, type ApprovedMessage } from '@prisma/client';
import type { MetaTemplate, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';

/**
 * What Meta said about a message, and what follows from it. Meta's events can come twice, late, in the
 * wrong order or never, and reading its list corrects them. Everything here only computes.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long after a message became advertising Meta still takes a request to look again. */
const CHECK_DAYS = 60;
/** A list read just after an event may not have the change yet. */
const LIST_IS_BEHIND_MS = HOUR;
/** A template is not in Meta's list at once. */
const LISTED_AFTER_MS = 10 * MINUTE;
const PAUSE_MS: Record<string, { pauses: number; ms: number }> = {
  FIRST_PAUSE: { pauses: 1, ms: 3 * HOUR },
  SECOND_PAUSE: { pauses: 2, ms: 6 * HOUR },
};

export const APPROVED_STATES = [
  'draft', // not sent yet
  'sending', // Meta has not confirmed that it has it
  'waiting',
  'refused',
  'decide', // approved, but as advertising: an owner or admin has to allow that
  'ready',
  'turns', // ready, and will count as advertising soon
  'ends', // ready, and Meta will soon refuse it
  'paused',
  'off',
  'archived',
  'gone', // no longer at Meta
] as const;
export type ApprovedState = (typeof APPROVED_STATES)[number];

type Row = ApprovedMessage;
type Change = Partial<Omit<Row, 'id' | 'organizationId' | 'wabaId' | 'examples'>>;

/** Meta charges more for it now. True from the announced moment on, also when no further event came. */
export const isAdvertising = (m: Row, now: Date): boolean => categoryOf(m, now) === ApprovedCategory.MARKETING;

function categoryOf(m: Row, now: Date): ApprovedCategory {
  return m.comingCategory && m.comingAt && m.comingAt <= now ? m.comingCategory : m.category;
}

export function stateOf(m: Row, now: Date): ApprovedState {
  if (m.status !== ApprovedStatus.APPROVED) return STATES[m.status];
  const category = categoryOf(m, now);
  if (category === ApprovedCategory.AUTHENTICATION) return 'refused'; // Meta refuses it within a day
  if (category === ApprovedCategory.MARKETING) return m.adAllowedAt ? 'ready' : 'decide';
  if (m.comingCategory === ApprovedCategory.AUTHENTICATION) return 'ends';
  return m.comingCategory === ApprovedCategory.MARKETING && !m.adAllowedAt ? 'turns' : 'ready';
}
const STATES: Record<Exclude<ApprovedStatus, 'APPROVED'>, ApprovedState> = {
  DRAFT: 'draft',
  SENDING: 'sending',
  WAITING: 'waiting',
  REFUSED: 'refused',
  PAUSED: 'paused',
  DISABLED: 'off',
  ARCHIVED: 'archived',
  GONE: 'gone',
};

/** The team may send it now. */
export const mayUse = (state: ApprovedState): boolean => ['ready', 'turns', 'ends'].includes(state);

/**
 * Whether Meta still takes a request to look at the category again, and until when. `until` is null when
 * Meta did not say when the message becomes advertising. Not for one that we sent as advertising ourselves.
 */
export function newCheck(m: Row, now: Date): { until: Date | null } | null {
  if (m.askedCategory === ApprovedCategory.MARKETING || m.status !== ApprovedStatus.APPROVED) return null;
  const isComing = m.comingCategory === ApprovedCategory.MARKETING;
  if (!isComing && m.category !== ApprovedCategory.MARKETING) return null;
  const from = isComing ? m.comingAt : m.adSince;
  if (!from) return isComing ? { until: null } : null;
  const until = new Date(from.getTime() + CHECK_DAYS * DAY);
  return until > now ? { until } : null;
}

/** An event about a message's status, or null when it is out of date or says nothing definite. */
export function afterStatusEvent(m: Row, value: MetaWebhookValue, at: Date): Change | null {
  const title = value.other_info?.title ?? '';
  const status = title === 'UNPAUSE' ? ApprovedStatus.APPROVED : EVENTS[value.event ?? ''];
  if (!status) return null;
  const pause = status === ApprovedStatus.PAUSED ? PAUSE_MS[title] : undefined;
  const pauseEnd: Change = pause
    ? { pausedUntil: new Date(at.getTime() + pause.ms), pauses: Math.max(m.pauses, pause.pauses) }
    : {};
  if (m.statusAt && at < m.statusAt) {
    // Only the event tells when a pause ends, also when the list told first that there is one.
    return pause && m.status === ApprovedStatus.PAUSED && !m.pausedUntil ? pauseEnd : null;
  }
  const change: Change = { ...inStatus(status), statusAt: at, ...pauseEnd };
  if (status === ApprovedStatus.REFUSED) {
    const { reason, recommendation } = value.rejection_info ?? {};
    change.refusedReason = reasonOf(value.reason);
    change.metaAdvice = [reason, recommendation].filter((v) => typeof v === 'string' && v.trim()).join(' ').slice(0, 600) || null;
  }
  const category = toCategory(value.message_template_category);
  if (category && !(m.categoryAt && at < m.categoryAt)) change.category = category;
  return settled(m, change, at);
}

/** An event about its category: a change that Meta made, or one that it announces a day before. */
export function afterCategoryEvent(m: Row, value: MetaWebhookValue, at: Date): Change | null {
  const [current, correct] = [toCategory(value.new_category), toCategory(value.correct_category)];
  if (!current) return null;
  const isComing = !!correct && correct !== current;
  const seconds = Number(value.category_update_timestamp);
  const comingAt = isComing && seconds > 0 ? new Date(seconds * 1000) : null;
  if (m.categoryAt && at < m.categoryAt) {
    // Only the event tells the day, also when the list told first that a change comes.
    return comingAt && !m.comingAt && current === m.category && correct === m.comingCategory ? { comingAt } : null;
  }
  return settled(m, {
    category: current,
    categoryAt: at,
    comingCategory: isComing ? correct : null,
    comingAt,
  }, at);
}

/**
 * What Meta's list says about a message. `lastReadAt` is when the list was read before: a change that no
 * event told us about can be as old as that.
 */
export function afterRead(m: Row, found: MetaTemplate, now: Date, lastReadAt: Date | null): Change {
  // A status we do not know is certainly not "approved", so nobody may send it.
  const status = LISTED[found.status] ?? ApprovedStatus.PAUSED;
  const change: Change = { metaId: found.id, statusAt: notBefore(m.statusAt, now), categoryAt: notBefore(m.categoryAt, now) };
  if (status !== m.status) Object.assign(change, inStatus(status));
  if (status === ApprovedStatus.REFUSED) change.refusedReason = reasonOf(found.rejectedReason) ?? m.refusedReason;

  change.category = toCategory(found.category) ?? m.category;
  const correct = toCategory(found.correctCategory);
  if (correct && correct !== change.category) {
    if (correct !== m.comingCategory) Object.assign(change, { comingCategory: correct, comingAt: null });
  } else if (change.category === m.comingCategory || !isRecent(m.categoryAt, now)) {
    Object.assign(change, { comingCategory: null, comingAt: null });
  }
  return settled(m, change, lastReadAt ?? now);
}

/** Meta counts every approved message of the account as advertising from now on. */
export function whenAllAreAds(m: Row, at: Date): Change | null {
  if (!WAS_APPROVED.has(m.status) || m.category !== ApprovedCategory.UTILITY) return null;
  return settled(m, { category: ApprovedCategory.MARKETING, categoryAt: at }, at);
}

/**
 * While that lasts, a change must not make an approved message the cheaper kind, whatever an event or an older list says.
 * One that is advertising already stays as it is, with the owner's permission.
 */
export function whileAllAreAds(m: Row, change: Change, now: Date): Change {
  const after = { ...m, ...change };
  if (!WAS_APPROVED.has(after.status) || ![after.category, after.comingCategory].includes(ApprovedCategory.UTILITY)) return change;
  const { adSince: _s, adAllowedAt: _a, adAllowedById: _b, openedAt: _o, openedById: _p, ...rest } = change;
  return settled(m, { ...rest, category: ApprovedCategory.MARKETING, comingCategory: null, comingAt: null }, now);
}

/** Meta's complete list does not have the message. */
export function whenNotListed(m: Row, now: Date): Change | null {
  if (!m.sentAt || now.getTime() - m.sentAt.getTime() < LISTED_AFTER_MS) return null;
  // Its answer got lost, and now it is clear that nothing had arrived.
  // Its name stays, in case Meta shows it after all.
  if (m.status === ApprovedStatus.SENDING) return { status: ApprovedStatus.DRAFT, sentAt: null };
  return m.status === ApprovedStatus.GONE ? null : { ...inStatus(ApprovedStatus.GONE), statusAt: notBefore(m.statusAt, now) };
}

/**
 * The list knows every event up to an hour ago. One that comes later than the list, but is older than that,
 * must not undo what it said. Younger ones still count, because the list can be behind.
 */
function notBefore(at: Date | null, now: Date): Date {
  const known = new Date(now.getTime() - LIST_IS_BEHIND_MS);
  return at && at > known ? at : known;
}

/** When to read Meta's list again, for messages about which no event has to come. */
export function nextRead(messages: Row[], now: Date): Date {
  const at = (ms: number): number => now.getTime() + ms;
  const times = messages.map((m) => {
    const sentAgo = m.sentAt ? now.getTime() - m.sentAt.getTime() : Infinity;
    if (m.status === ApprovedStatus.SENDING && sentAgo < DAY) return at(5 * MINUTE);
    if (m.status === ApprovedStatus.WAITING && sentAgo < 3 * DAY) return at(HOUR);
    if (m.status === ApprovedStatus.PAUSED && m.pausedUntil) {
      if (m.pausedUntil > now) return m.pausedUntil.getTime() + MINUTE;
      if (now.getTime() - m.pausedUntil.getTime() < DAY / 2) return at(HOUR);
    }
    return m.comingAt && m.comingAt > now ? m.comingAt.getTime() + 5 * MINUTE : at(DAY);
  });
  return new Date(Math.min(at(DAY), ...times));
}

/** What an answer to a new template tells. Its id must be known before anything else can be asked about it. */
export function afterSending(m: Row, answer: { id: string; status?: string; category?: string }): Change {
  const category = toCategory(answer.category);
  return settled(m, {
    ...inStatus(LISTED[answer.status ?? ''] ?? ApprovedStatus.WAITING),
    metaId: answer.id,
    ...(category && { category }),
  }, m.sentAt ?? new Date());
}

/**
 * The same, when an event was faster than the answer. The event is newer, but need not name the category. So
 * if the answer says advertising, somebody has to allow it. Meta's list corrects this if it was wrong.
 */
export function afterLateAnswer(m: Row, answer: { id: string; category?: string }): Change {
  const isAd = !m.categoryAt && toCategory(answer.category) === ApprovedCategory.MARKETING;
  return settled(m, { metaId: answer.id, ...(isAd && { category: ApprovedCategory.MARKETING }) }, m.sentAt ?? new Date());
}

/** Everything that Meta said about the text before is out of date once a text goes to it. */
export const FRESH = {
  statusAt: null, metaId: null, categoryAt: null, adSince: null, comingCategory: null, comingAt: null,
  adAllowedAt: null, adAllowedById: null, openedAt: null, openedById: null, pauses: 0, pausedUntil: null,
  refusedReason: null, metaAdvice: null,
} satisfies Change;

/** Whether an update would change anything. */
export const isNews = (m: Row, change: Change): boolean =>
  Object.entries(change).some(([key, value]) => String(m[key as keyof Row]) !== String(value));

/** Whether people would see a difference. Up to when we know Meta's events is only for us. */
export const isVisible = (m: Row, change: Change): boolean =>
  isNews(m, { ...change, statusAt: m.statusAt, categoryAt: m.categoryAt });

const EVENTS: Record<string, ApprovedStatus | undefined> = {
  APPROVED: ApprovedStatus.APPROVED,
  REINSTATED: ApprovedStatus.APPROVED,
  PENDING: ApprovedStatus.WAITING,
  IN_APPEAL: ApprovedStatus.WAITING,
  REJECTED: ApprovedStatus.REFUSED,
  PAUSED: ApprovedStatus.PAUSED,
  DISABLED: ApprovedStatus.DISABLED,
  ARCHIVED: ApprovedStatus.ARCHIVED,
  PENDING_DELETION: ApprovedStatus.GONE,
  DELETED: ApprovedStatus.GONE,
};
/** The list uses the same words, but only for states. */
const LISTED = EVENTS;

const WAS_APPROVED = new Set<ApprovedStatus>(['APPROVED', 'PAUSED', 'DISABLED', 'ARCHIVED']);

const inStatus = (status: ApprovedStatus): Change => ({ status, pausedUntil: null, refusedReason: null, metaAdvice: null });

/** Keep what belongs to the category true. `since` is when it can have changed at the earliest. */
function settled(m: Row, change: Change, since: Date): Change {
  const after = { ...m, ...change };
  if (after.category === after.comingCategory) Object.assign(change, { comingCategory: null, comingAt: null });
  if (after.category === ApprovedCategory.MARKETING) {
    if (m.category !== ApprovedCategory.MARKETING) {
      // Approved as advertising from the start: Meta counts the days from when it got the message.
      change.adSince = WAS_APPROVED.has(m.status) ? since : (m.sentAt ?? since);
    }
  } else if (after.comingCategory !== ApprovedCategory.MARKETING) {
    // No advertising (any more), so a permission and a question about it are over. If it ever becomes
    // advertising again, somebody has to allow it again.
    Object.assign(change, { adSince: null, openedAt: null, openedById: null });
    if (m.askedCategory !== ApprovedCategory.MARKETING) Object.assign(change, { adAllowedAt: null, adAllowedById: null });
  }
  return change;
}

const isRecent = (at: Date | null, now: Date): boolean => !!at && now.getTime() - at.getTime() < LIST_IS_BEHIND_MS;

function toCategory(value: unknown): ApprovedCategory | null {
  const name = typeof value === 'string' ? value.toUpperCase() : '';
  return name in ApprovedCategory ? (name as ApprovedCategory) : null;
}

/** Meta's word for why, such as TAG_CONTENT_MISMATCH. */
const reasonOf = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Z_]{1,64}$/.test(value) && value !== 'NONE' ? value : null;

/** The first message to a stranger is advertising to Meta, whatever it says. So it is sent as that. */
export const askedCategoryOf = (purpose: ApprovedPurpose | null): ApprovedCategory =>
  purpose === ApprovedPurpose.FIRST_MESSAGE ? ApprovedCategory.MARKETING : ApprovedCategory.UTILITY;
