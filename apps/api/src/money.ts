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

/**
 * Supported currencies and how many minor-unit digits Stripe uses for each, i.e. how to read an
 * integer amount. This is an explicit table, NOT the runtime's Intl/CLDR data: CLDR's *display*
 * digits differ from minor units for several currencies (e.g. HUF, IDR show 0 decimals but have
 * 2), and would vary with the ICU version.
 *
 * Source: Stripe's currency documentation ("zero-decimal" and "three-decimal" currencies), as
 * known to the author; re-check against https://docs.stripe.com/currencies before adding to it.
 * Currencies with special Stripe rules (ISK, HUF, TWD, UGX) are deliberately NOT supported: an
 * event in one of them is rejected and dead-lettered for a human rather than misread by 100x.
 */
// prettier-ignore
export const MINOR_UNITS: Readonly<Record<string, 0 | 2 | 3>> = Object.freeze({
  // Two-decimal (the common case; a deliberately small, well-understood set).
  USD: 2, EUR: 2, GBP: 2, CAD: 2, AUD: 2, NZD: 2, CHF: 2, SEK: 2, NOK: 2, DKK: 2, PLN: 2,
  CZK: 2, SGD: 2, HKD: 2, MXN: 2, BRL: 2, INR: 2, ZAR: 2, AED: 2, ILS: 2, THB: 2, MYR: 2,
  PHP: 2, RON: 2, BGN: 2, IDR: 2,
  // Zero-decimal per Stripe.
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, JPY: 0, KMF: 0, KRW: 0, MGA: 0, PYG: 0, RWF: 0, VND: 0,
  VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  // Three-decimal per Stripe.
  BHD: 3, JOD: 3, KWD: 3, OMR: 3, TND: 3,
});

const CURRENCY = /^[A-Z]{3}$/;

export function isSupportedCurrency(currency: string): boolean {
  return Object.hasOwn(MINOR_UNITS, currency);
}

export function assertCurrency(currency: string): void {
  if (!CURRENCY.test(currency)) {
    throw new MoneyError(
      `currency must be an upper-case ISO 4217 code, got ${JSON.stringify(currency)}`,
    );
  }
  if (!isSupportedCurrency(currency)) {
    throw new MoneyError(`currency ${currency} is not supported (see MINOR_UNITS in money.ts)`);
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

/** Number of minor-unit digits for a supported currency (USD 2, JPY 0, KWD 3). */
export function minorUnitDigits(currency: string): 0 | 2 | 3 {
  assertCurrency(currency);
  const digits = MINOR_UNITS[currency];
  if (digits === undefined) throw new MoneyError(`currency ${currency} is not supported`);
  return digits;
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

/**
 * Locale-formatted, e.g. "$1,234.56". Intl formats the exact decimal string (no float), and the
 * fraction digits are pinned to our minor units so Intl never re-rounds to CLDR display digits.
 */
export function formatMoney(m: Money, locale = 'en-US'): string {
  const digits = minorUnitDigits(m.currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: m.currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(toDecimalString(m) as Intl.StringNumericLiteral);
}
