import type { ApprovedMessage } from '@prisma/client';
import {
  afterCategoryEvent,
  afterRead,
  afterSending,
  afterStatusEvent,
  isAdvertising,
  mayUse,
  newCheck,
  nextRead,
  stateOf,
  whenNotListed,
  whileAllAreAds,
} from './state';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date('2027-01-10T12:00:00Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const seconds = (at: Date): number => at.getTime() / 1000;

const message = (more: Partial<ApprovedMessage> = {}): ApprovedMessage => ({
  id: 'm', organizationId: 'o', wabaId: 'w', name: 'Visit', text: 'Hello', language: 'en', examples: {}, purpose: null,
  status: 'WAITING', statusAt: null, sentAt: ago(DAY), metaId: '1', metaName: 'visit_1', oldMetaId: null, oldMetaName: null,
  category: 'UTILITY', askedCategory: 'UTILITY', categoryAt: null, adSince: null, comingCategory: null, comingAt: null,
  adAllowedAt: null, adAllowedById: null, openedAt: null, openedById: null, pauses: 0, pausedUntil: null,
  refusedReason: null, metaAdvice: null, createdAt: ago(DAY), updatedAt: ago(DAY), ...more,
});
const with_ = (m: ApprovedMessage, change: Partial<ApprovedMessage> | null): ApprovedMessage => ({ ...m, ...change });
const listed = (more: object = {}) => ({ id: '1', name: 'visit_1', status: 'APPROVED', category: 'UTILITY', ...more });

describe('the state of an approved message', () => {
  it.each([
    ['APPROVED', 'ready'], ['REINSTATED', 'ready'], ['REJECTED', 'refused'], ['PAUSED', 'paused'], ['DISABLED', 'off'],
    ['ARCHIVED', 'archived'], ['DELETED', 'gone'], ['PENDING_DELETION', 'gone'], ['PENDING', 'waiting'], ['IN_APPEAL', 'waiting'],
  ])('follows the event %s', (event, state) => {
    expect(stateOf(with_(message(), afterStatusEvent(message(), { event }, NOW)), NOW)).toBe(state);
  });

  it.each(['FLAGGED', 'LOCKED', 'UNARCHIVED', 'LIMIT_EXCEEDED', 'SOMETHING_NEW', undefined])('does not guess what %s means', (event) => {
    expect(afterStatusEvent(message(), { event }, NOW)).toBeNull();
  });

  it('ignores an event that is older than the last one, and takes the same one twice', () => {
    const approved = with_(message(), afterStatusEvent(message(), { event: 'APPROVED' }, NOW));
    expect(afterStatusEvent(approved, { event: 'PENDING' }, ago(1000))).toBeNull();
    expect(with_(approved, afterStatusEvent(approved, { event: 'APPROVED' }, NOW))).toEqual(approved);
  });

  it('knows how long a pause takes only when Meta says which one it is', () => {
    const pausedBy = (title?: string) => with_(message(), afterStatusEvent(message({ status: 'APPROVED' }), { event: 'PAUSED', other_info: { title } }, NOW));
    expect(pausedBy('FIRST_PAUSE')).toMatchObject({ pauses: 1, pausedUntil: ago(-3 * HOUR) });
    expect(pausedBy('SECOND_PAUSE')).toMatchObject({ pauses: 2, pausedUntil: ago(-6 * HOUR) });
    expect(pausedBy('RATE_LIMITING_PAUSE')).toMatchObject({ pauses: 0, pausedUntil: null });
    expect(pausedBy()).toMatchObject({ status: 'PAUSED', pausedUntil: null });
  });

  it('ends a pause with an event, or with the list when no event came', () => {
    const paused = message({ status: 'PAUSED', pausedUntil: ago(HOUR), pauses: 1 });
    expect(nextRead([message({ status: 'PAUSED', pausedUntil: ago(-HOUR) })], NOW)).toEqual(ago(-HOUR - 60_000));
    expect(with_(paused, afterStatusEvent(paused, { event: 'PAUSED', other_info: { title: 'UNPAUSE' } }, NOW))).toMatchObject({ status: 'APPROVED', pausedUntil: null, pauses: 1 });
    expect(with_(paused, afterRead(paused, listed(), NOW, ago(DAY)))).toMatchObject({ status: 'APPROVED', pausedUntil: null });
    // Meta still calls it paused: the end is unknown now, and we ask again soon.
    expect(with_(paused, afterRead(paused, listed({ status: 'PAUSED' }), NOW, null)).status).toBe('PAUSED');
    expect(nextRead([paused], NOW)).toEqual(ago(-HOUR));
  });

  it('keeps what Meta says about a refusal, but not "NONE"', () => {
    const refused = (value: object) => afterStatusEvent(message(), { event: 'REJECTED', ...value }, NOW);
    expect(refused({ reason: 'NONE' })).toMatchObject({ refusedReason: null, metaAdvice: null });
    expect(refused({ reason: 'INVALID_FORMAT', rejection_info: { reason: 'Two blanks.', recommendation: 'Add words.' } }))
      .toMatchObject({ refusedReason: 'INVALID_FORMAT', metaAdvice: 'Two blanks. Add words.' });
    expect(afterRead(message(), listed({ status: 'REJECTED', rejectedReason: 'SCAM' }), NOW, null)).toMatchObject({ refusedReason: 'SCAM' });
  });

  it('may be sent by nobody when Meta gives a status we do not know', () => {
    const m = message({ status: 'APPROVED' });
    expect(mayUse(stateOf(with_(m, afterRead(m, listed({ status: 'BRAND_NEW' }), NOW, null)), NOW))).toBe(false);
  });
});

describe('when Meta counts it as advertising', () => {
  const approvedAsAd = with_(message(), afterStatusEvent(message(), { event: 'APPROVED', message_template_category: 'MARKETING' }, NOW));

  it('waits for an owner or admin, and Meta counts the 60 days from when it got the message', () => {
    expect(stateOf(approvedAsAd, NOW)).toBe('decide');
    expect(newCheck(approvedAsAd, NOW)).toEqual({ until: ago(DAY - 60 * DAY) });
    expect(newCheck(approvedAsAd, ago(-60 * DAY))).toBeNull();
    expect(stateOf({ ...approvedAsAd, adAllowedAt: NOW }, NOW)).toBe('ready');
    expect(newCheck({ ...approvedAsAd, adAllowedAt: NOW }, NOW)).not.toBeNull(); // also while it is in use
  });

  it('needs no decision when it was sent as advertising', () => {
    const first = message({ askedCategory: 'MARKETING', category: 'MARKETING', adAllowedAt: ago(DAY) });
    const approved = with_(first, afterStatusEvent(first, { event: 'APPROVED', message_template_category: 'MARKETING' }, NOW));
    expect(stateOf(approved, NOW)).toBe('ready');
    expect(newCheck(approved, NOW)).toBeNull();
  });

  describe('from tomorrow', () => {
    const tomorrow = ago(-DAY);
    const announced = { new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: seconds(tomorrow) };
    const ready = message({ status: 'APPROVED' });
    const turns = with_(ready, afterCategoryEvent(ready, announced, NOW));

    it('works until then, and after that nobody can use it, also when no event comes', () => {
      expect([stateOf(turns, NOW), isAdvertising(turns, NOW)]).toEqual(['turns', false]);
      expect([stateOf(turns, tomorrow), isAdvertising(turns, tomorrow)]).toEqual(['decide', true]);
      expect(newCheck(turns, NOW)).toEqual({ until: ago(-61 * DAY) });
      expect(nextRead([turns], NOW).getTime()).toBeLessThanOrEqual(NOW.getTime() + DAY);
    });

    it('goes on when it was allowed before', () => {
      const allowed = { ...turns, adAllowedAt: NOW };
      expect(stateOf(allowed, NOW)).toBe('ready');
      const done = with_(allowed, afterCategoryEvent(allowed, { previous_category: 'UTILITY', new_category: 'MARKETING' }, tomorrow));
      expect(done).toMatchObject({ category: 'MARKETING', comingCategory: null, comingAt: null, adSince: tomorrow });
      expect([stateOf(done, tomorrow), isAdvertising(done, tomorrow)]).toEqual(['ready', true]);
    });

    it('ignores the announcement when it comes after the change', () => {
      const done = with_(ready, afterCategoryEvent(ready, { previous_category: 'UTILITY', new_category: 'MARKETING' }, tomorrow));
      expect(afterCategoryEvent(done, announced, NOW)).toBeNull();
    });

    it('is not undone by a list that is behind, but by one that is not', () => {
      expect(with_(turns, afterRead(turns, listed(), ago(-60_000), null))).toMatchObject({ comingCategory: 'MARKETING', comingAt: tomorrow });
      const cleared = with_({ ...turns, adAllowedAt: NOW, openedAt: NOW }, afterRead(turns, listed(), ago(-2 * HOUR), null));
      expect(cleared).toMatchObject({ comingCategory: null, comingAt: null, adAllowedAt: null, openedAt: null });
      expect(stateOf(cleared, tomorrow)).toBe('ready');
    });

    it('keeps the day when the list says the same without a day', () => {
      expect(with_(turns, afterRead(turns, listed({ correctCategory: 'MARKETING' }), ago(-2 * HOUR), null))).toMatchObject({ comingAt: tomorrow });
    });
  });

  it('says that the day is unknown when only the list told us', () => {
    const ready = message({ status: 'APPROVED' });
    const turns = with_(ready, afterRead(ready, listed({ correctCategory: 'MARKETING' }), NOW, ago(DAY)));
    expect(turns).toMatchObject({ comingCategory: 'MARKETING', comingAt: null });
    expect([stateOf(turns, NOW), newCheck(turns, NOW)]).toEqual(['turns', { until: null }]);
    // The same category as now means that it already changed.
    expect(with_(ready, afterRead(ready, listed({ correctCategory: 'UTILITY' }), NOW, null)).comingCategory).toBeNull();
    expect(with_(ready, afterRead(ready, listed({ correctCategory: '' }), NOW, null)).comingCategory).toBeNull();
  });

  it('counts the 60 days from the read before when nobody told us of the change', () => {
    const ready = message({ status: 'APPROVED' });
    expect(afterRead(ready, listed({ category: 'MARKETING' }), NOW, ago(DAY / 2))).toMatchObject({ adSince: ago(DAY / 2) });
  });

  it('needs a new yes when Meta agreed that it is none, and changes its mind later', () => {
    const allowed = { ...approvedAsAd, adAllowedAt: NOW, adAllowedById: 'u', openedAt: NOW };
    const agreed = with_(allowed, afterCategoryEvent(allowed, { previous_category: 'MARKETING', new_category: 'UTILITY' }, ago(-HOUR)));
    expect(agreed).toMatchObject({ adAllowedAt: null, adAllowedById: null, openedAt: null, adSince: null });
    const again = with_(agreed, afterCategoryEvent(agreed, { previous_category: 'UTILITY', new_category: 'MARKETING' }, ago(-2 * HOUR)));
    expect(stateOf(again, ago(-2 * HOUR))).toBe('decide');
  });

  it('is not called advertising when Meta takes it for a sign-in code', () => {
    const ready = message({ status: 'APPROVED' });
    const ends = with_(ready, afterCategoryEvent(ready, { new_category: 'UTILITY', correct_category: 'AUTHENTICATION', category_update_timestamp: seconds(ago(-DAY)) }, NOW));
    expect([stateOf(ends, NOW), newCheck(ends, NOW), stateOf(ends, ago(-DAY))]).toEqual(['ends', null, 'refused']);
  });
});

describe('an answer that got lost', () => {
  const sending = message({ status: 'SENDING', metaId: null, sentAt: ago(20 * 60_000) });

  it('is found in the list, or known not to have arrived', () => {
    expect(stateOf(with_(sending, afterRead(sending, listed({ status: 'PENDING' }), NOW, null)), NOW)).toBe('waiting');
    expect(whenNotListed(sending, NOW)).toMatchObject({ status: 'DRAFT' });
    expect(whenNotListed({ ...sending, sentAt: ago(60_000) }, NOW)).toBeNull(); // perhaps not listed yet
    expect(nextRead([sending], NOW)).toEqual(ago(-5 * 60_000));
  });

  it('differs from a message that somebody deleted at Meta', () => {
    expect(whenNotListed(message({ status: 'APPROVED' }), NOW)).toMatchObject({ status: 'GONE' });
  });

  it('may say at once that it is advertising', () => {
    expect(with_(sending, afterSending(sending, { id: '9', status: 'APPROVED', category: 'MARKETING' })))
      .toMatchObject({ metaId: '9', status: 'APPROVED', category: 'MARKETING', adSince: sending.sentAt });
  });
});

describe("an event that comes after Meta's list, but is older", () => {
  const EARLIER = ago(3 * HOUR);
  const approved = message({ status: 'APPROVED', statusAt: ago(5 * HOUR) });

  it('does not make advertising ordinary again, and keeps a permission', () => {
    const read = with_(message({ adAllowedAt: NOW, adAllowedById: 'u' }), afterRead(message(), listed({ category: 'MARKETING' }), NOW, null));
    const late = with_(read, afterStatusEvent(read, { event: 'APPROVED', message_template_category: 'UTILITY' }, EARLIER));
    expect(late).toMatchObject({ category: 'MARKETING', adAllowedById: 'u' });
    expect(afterCategoryEvent(read, { new_category: 'UTILITY' }, EARLIER)).toBeNull();
  });

  it('does not end a pause, or start one that the list knows is over', () => {
    const paused = with_(approved, afterRead(approved, listed({ status: 'PAUSED' }), NOW, null));
    expect(afterStatusEvent(paused, { event: 'APPROVED' }, EARLIER)).toBeNull();
    const ready = with_(approved, afterRead(approved, listed(), NOW, null)); // the list changed nothing
    expect(afterStatusEvent(ready, { event: 'PAUSED', other_info: { title: 'FIRST_PAUSE' } }, EARLIER)).toBeNull();
    const gone = with_(approved, whenNotListed(approved, NOW));
    expect(afterStatusEvent(gone, { event: 'APPROVED' }, EARLIER)).toBeNull();
  });

  it('still counts when it is so young that the list may not have it', () => {
    const ready = with_(approved, afterRead(approved, listed(), NOW, null));
    expect(afterStatusEvent(ready, { event: 'PAUSED' }, ago(HOUR / 2))).toMatchObject({ status: 'PAUSED' });
    expect(afterCategoryEvent(ready, { new_category: 'MARKETING' }, ago(HOUR / 2))).toMatchObject({ category: 'MARKETING' });
  });

  it('still tells what the list does not say: the day of a change, and the end of a pause', () => {
    const turns = with_(approved, afterRead(approved, listed({ correctCategory: 'MARKETING' }), NOW, null));
    const day = new Date(NOW.getTime() + 20 * HOUR);
    const event = { new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: seconds(day) };
    expect(turns.comingAt).toBeNull();
    expect(afterCategoryEvent(turns, event, EARLIER)).toEqual({ comingAt: day });
    const paused = with_(approved, afterRead(approved, listed({ status: 'PAUSED' }), NOW, null));
    expect(afterStatusEvent(paused, { event: 'PAUSED', other_info: { title: 'SECOND_PAUSE' } }, EARLIER)).toEqual({
      pausedUntil: new Date(NOW.getTime() + 3 * HOUR), pauses: 2,
    });
  });

  describe('while Meta counts all of an account as advertising', () => {
    const during = (m: ApprovedMessage, change: Partial<ApprovedMessage>) => with_(m, whileAllAreAds(m, change, NOW));
    const allowed = { category: 'MARKETING', adAllowedAt: ago(DAY), adAllowedById: 'u', adSince: ago(DAY) } as const;

    it('makes no approved message cheaper', () => {
      expect(during(message(), { status: 'APPROVED', category: 'UTILITY' })).toMatchObject({ status: 'APPROVED', category: 'MARKETING', adAllowedAt: null, adSince: ago(DAY) });
      expect(during(message({ status: 'APPROVED' }), { comingCategory: null })).toMatchObject({ category: 'MARKETING', adSince: NOW });
      const later = during(message({ status: 'APPROVED', ...allowed }), { comingCategory: 'UTILITY', comingAt: NOW });
      expect(isAdvertising(later, NOW)).toBe(true);
    });

    it('keeps what an owner allowed, and follows the rest', () => {
      const m = message({ status: 'PAUSED', ...allowed });
      expect(during(m, { status: 'APPROVED', category: 'UTILITY', adAllowedAt: null, adAllowedById: null, adSince: null })).toMatchObject({ status: 'APPROVED', ...allowed });
      expect(during(m, { status: 'GONE', category: 'UTILITY' })).toMatchObject({ status: 'GONE', category: 'UTILITY' });
      expect(during(message(), { status: 'REFUSED' })).toMatchObject({ status: 'REFUSED', category: 'UTILITY' });
    });
  });
});
