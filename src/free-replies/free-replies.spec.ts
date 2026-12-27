import { isTimeZone, wallClock } from 'src/common/clock';
import { monthAt, priceOf, stateOf, type Facts } from './free-replies';
import { zoneOfMeta } from './meta-time-zones';

const facts = (more: Partial<Facts>): Facts => ({ free: 0, isCharged: false, isRefused: false, hasPayment: false, isZoneKnown: true, ...more });

describe('free replies', () => {
  it('says less and less until they are used up', () => {
    const at = (free: number) => stateOf(facts({ free }));
    expect([0, 799, 800, 949, 950, 999, 1000, 1001].map(at)).toEqual(['FINE', 'FINE', 'LOW', 'LOW', 'ENDING', 'ENDING', 'OUT', 'OUT']);
  });

  it.each<[Partial<Facts>, string]>([
    [{ free: 990, hasPayment: true }, 'FINE'], // nothing will stop
    [{ free: 1000, hasPayment: true }, 'PAID'],
    [{ free: 300, isCharged: true }, 'PAID'], // another program used the others
    [{ free: 1000, isRefused: true }, 'REFUSED'],
    [{ free: 12, isRefused: true, isZoneKnown: false }, 'REFUSED'],
    [{ free: 12, isZoneKnown: false }, 'UNKNOWN'],
  ])('%j is %s', (more, state) => expect(stateOf(facts(more))).toBe(state));

  it.each([
    [{ category: 'service', type: 'free_customer_service', subtype: 'free_tier' }, 'FREE'],
    [{ category: 'service', type: 'free_customer_service' }, 'FREE'],
    [{ category: 'service', type: 'free_customer_service', subtype: 'something_new' }, 'FREE'], // never promise too many
    [{ category: 'service', type: 'free_customer_service', subtype: 'paid_exempt' }, 'EXEMPT'],
    [{ category: 'service', type: 'regular' }, 'CHARGED'],
    [{ category: 'service', type: 'free_entry_point' }, null], // after an advertisement
    [{ category: 'utility', type: 'regular' }, null], // an approved message
    [{ category: 'marketing', type: 'free_customer_service', subtype: 'free_tier' }, null],
    [undefined, null],
  ])('%j costs %s', (pricing, price) => expect(priceOf(pricing)).toBe(price));

  it('knows when a month begins on the clock of the account, also when clocks change', () => {
    const at = new Date('2026-11-01T06:30:00Z');
    expect(monthAt('Europe/London', at)).toEqual({ month: '2026-11', from: new Date('2026-11-01T00:00Z'), to: new Date('2026-12-01T00:00Z') });
    // There it is still October, and clocks change on 1 November.
    expect(monthAt('America/Los_Angeles', at)).toEqual({ month: '2026-10', from: new Date('2026-10-01T07:00Z'), to: new Date('2026-11-01T07:00Z') });
    expect(monthAt('America/Los_Angeles', new Date('2026-12-31T23:00Z'))).toEqual({
      month: '2026-12', from: new Date('2026-12-01T08:00Z'), to: new Date('2027-01-01T08:00Z'),
    });
    expect(monthAt(null, at).from).toEqual(new Date('2026-11-01T00:00Z'));
  });

  it('knows every time zone of Meta, and finds the first minute of its months', () => {
    expect([1, 7, 58, 369, 371, 591].map(zoneOfMeta)).toEqual([
      'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Etc/GMT+0', 'Etc/GMT+10', 'America/Coyhaique',
    ]);
    expect([0, 592, -1, Number.NaN].map(zoneOfMeta)).toEqual([null, null, null, null]);
    const ids = Array.from({ length: 591 }, (_, i) => i + 1);
    const unknown = ids.filter((id) => !isTimeZone(zoneOfMeta(id)!));
    expect(unknown.length).toBeLessThan(3); // a server with older tables may lack the newest
    for (const zone of new Set(ids.filter((id) => !unknown.includes(id)).map((id) => zoneOfMeta(id)!))) {
      for (const day of ['2026-10-15', '2027-03-15']) {
        const { month, from } = monthAt(zone, new Date(`${day}T12:00Z`));
        const [first, before] = [from.getTime(), from.getTime() - 60_000].map((t) => wallClock(zone, new Date(t)).date);
        if (first !== `${month}-01` || before.startsWith(month)) throw new Error(`${zone} ${month}: ${from.toISOString()}`);
      }
    }
  });
});
