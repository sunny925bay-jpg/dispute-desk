import { minorUnitDigits } from './money';

/**
 * Parse what an agent types ("12.34", "12", "1,234.50") into integer minor units using string
 * arithmetic only. Returns null if it is not a valid positive amount for the currency.
 */
export function parseAmountToCents(input: string, currency: string): number | null {
  const digits = minorUnitDigits(currency);
  const s = input.trim().replace(/,/g, '');
  const re = digits === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${digits}})?$`);
  if (!re.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const cents = Number(whole + frac.padEnd(digits, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}
