/**
 * The ways one mobile number is written. Brazil, Mexico and Argentina have a digit for mobiles that WhatsApp's own id
 * has or lacks, whatever people type: "For Brazil and Mexico, the extra added prefix of the phone number may be
 * modified by the Cloud API." The number itself comes first.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers
 */
export function sameNumber(waId: string): string[] {
  const WAYS: [RegExp, string][] = [
    [/^52(\d{10})$/, '521$1'],
    [/^521(\d{10})$/, '52$1'],
    [/^54(\d{10})$/, '549$1'],
    [/^549(\d{10})$/, '54$1'],
    [/^55(\d\d)([6-9]\d{7})$/, '55$19$2'],
    [/^55(\d\d)9([6-9]\d{7})$/, '55$1$2'],
  ];
  const other = WAYS.find(([shape]) => shape.test(waId));
  return other ? [waId, waId.replace(other[0], other[1])] : [waId];
}

/** The same for both ways: what is locked or remembered under it counts for the person, however the number is written. */
export const oneWay = (waId: string): string => sameNumber(waId).sort()[0]!;
