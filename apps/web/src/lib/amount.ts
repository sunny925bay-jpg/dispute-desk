import { minorUnitDigits } from './money';

export type AmountParse =
  { ok: true; cents: number } | { ok: false; reason: 'format' | 'zero' | 'too_large' };

/**
 * Parse what an agent types into integer minor units, using string arithmetic only.
 *
 * Accepted: plain digits with an optional "." decimal part ("12", "12.5", "12.34"), and commas
 * ONLY as thousands separators in groups of three ("1,234.50"). Anything else, notably a
 * European decimal comma ("1,50", "2,0"), is rejected rather than guessed: silently reading
 * "2,0" as 20.00 would refund ten times the intended amount.
 */
export function parseAmount(input: string, currency: string): AmountParse {
  const digits = minorUnitDigits(currency);
  const s = input.trim();
  const frac = digits === 0 ? '' : `(\\.\\d{1,${String(digits)}})?`;
  const plain = new RegExp(`^\\d+${frac}$`);
  const grouped = new RegExp(`^\\d{1,3}(,\\d{3})+${frac}$`);
  if (!plain.test(s) && !grouped.test(s)) return { ok: false, reason: 'format' };
  const [whole = '0', fraction = ''] = s.replace(/,/g, '').split('.');
  const cents = Number(whole + fraction.padEnd(digits, '0'));
  if (!Number.isSafeInteger(cents)) return { ok: false, reason: 'too_large' };
  if (cents <= 0) return { ok: false, reason: 'zero' };
  return { ok: true, cents };
}

/** Convenience: the parsed cents, or null if invalid. */
export function parseAmountToCents(input: string, currency: string): number | null {
  const r = parseAmount(input, currency);
  return r.ok ? r.cents : null;
}
