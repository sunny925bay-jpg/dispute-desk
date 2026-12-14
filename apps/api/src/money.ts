/**
 * Money is an integer number of minor units plus an ISO 4217 currency code. Never a float.
 * Every constructor validates; arithmetic refuses to mix currencies or leave the safe range.
 */

export interface Money {
  readonly amountCents: number;
  readonly currency: string;
}

export class MoneyError extends Error {
  override name = 'MoneyError';
}

const CURRENCY = /^[A-Z]{3}$/;

export function assertCurrency(currency: string): void {
  if (!CURRENCY.test(currency)) {
    throw new MoneyError(
      `currency must be an upper-case ISO 4217 code, got ${JSON.stringify(currency)}`,
    );
  }
}

export function assertCents(amountCents: number): void {
  if (!Number.isSafeInteger(amountCents)) {
    throw new MoneyError(`amount must be a safe integer number of minor units, got ${amountCents}`);
  }
}

export function money(amountCents: number, currency: string): Money {
  assertCents(amountCents);
  assertCurrency(currency);
  return Object.freeze({ amountCents, currency });
}

/** Stripe sends amounts in minor units already, with lower-case currency codes. */
export function fromStripe(amount: number, currency: string): Money {
  return money(amount, currency.toUpperCase());
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError(`cannot combine ${a.currency} and ${b.currency}`);
  }
}

export function add(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.amountCents + b.amountCents, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.amountCents - b.amountCents, a.currency);
}

export function negate(a: Money): Money {
  return money(0 - a.amountCents, a.currency);
}

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b);
  return a.amountCents === b.amountCents ? 0 : a.amountCents < b.amountCents ? -1 : 1;
}

export function sum(items: readonly Money[], currency: string): Money {
  return items.reduce((acc, m) => add(acc, m), money(0, currency));
}

/** Number of minor-unit digits for a currency (USD 2, JPY 0, KWD 3), per the runtime's ICU data. */
export function minorUnitDigits(currency: string): number {
  assertCurrency(currency);
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/**
 * Exact decimal string for display, e.g. 123456 USD -> "1234.56", -5 USD -> "-0.05",
 * 500 JPY -> "500". Built with string arithmetic so no floating point is involved.
 */
export function toDecimalString(m: Money): string {
  const digits = minorUnitDigits(m.currency);
  const negative = m.amountCents < 0;
  const abs = String(Math.abs(m.amountCents)).padStart(digits + 1, '0');
  const whole = digits === 0 ? abs : abs.slice(0, -digits);
  const frac = digits === 0 ? '' : `.${abs.slice(-digits)}`;
  return `${negative ? '-' : ''}${whole}${frac}`;
}

/** Locale-formatted, e.g. "$1,234.56". Intl formats the exact decimal string (no float). */
export function formatMoney(m: Money, locale = 'en-US'): string {
  // Intl.NumberFormat accepts decimal strings exactly (ES2023); cast for older lib typings.
  const value = toDecimalString(m) as unknown as number;
  return new Intl.NumberFormat(locale, { style: 'currency', currency: m.currency }).format(value);
}
