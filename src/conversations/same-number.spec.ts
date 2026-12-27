import { sameNumber } from './same-number';

describe('sameNumber', () => {
  it.each([
    ['525512345678', '5215512345678'],
    ['541112345678', '5491112345678'],
    ['551181234567', '5511981234567'],
  ])('knows %s and %s as one', (short, long) => {
    expect(sameNumber(short)).toEqual([short, long]);
    expect(sameNumber(long)).toEqual([long, short]);
  });

  it.each(['4915112345678', '15550003001', '551132345678', '52155'])('leaves %s alone', (waId) => expect(sameNumber(waId)).toEqual([waId]));
});
