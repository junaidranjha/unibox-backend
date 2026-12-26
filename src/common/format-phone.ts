/** Country codes of one or two digits. All others have three. */
const SHORT_CODES = /^(?:[17]|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])/;

/** "+92 300 123 4567", as the web app shows it (`formatPhone` in its utils.ts). */
export function formatPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 8) return digits && `+${digits}`;
  const code = SHORT_CODES.exec(digits)?.[0] ?? digits.slice(0, 3);
  const rest = digits.slice(code.length);
  // Groups of three with a last one of four, or fours when that does not work out.
  const groups = rest.length % 3 === 1 ? /\d{3}(?=\d{4})|\d+$/g : rest.length % 3 === 0 ? /\d{3}/g : /\d{4}|\d+/g;
  return `+${code} ${rest.match(groups)!.join(' ')}`;
}
