import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MINOR_UNITS,
  MoneyError,
  add,
  compare,
  formatMoney,
  fromStripe,
  minorUnitDigits,
  money,
  negate,
  subtract,
  sum,
  toDecimalString,
} from '../../src/money.js';

describe('money helpers', () => {
  it('constructs frozen integer money', () => {
    const m = money(1234, 'USD');
    expect(m).toEqual({ amountCents: 1234, currency: 'USD' });
    expect(Object.isFrozen(m)).toBe(true);
  });

  it.each([
    [10.5, 'USD'],
    [Number.NaN, 'USD'],
    [Number.POSITIVE_INFINITY, 'USD'],
    [2 ** 53, 'USD'],
    [1, 'usd'],
    [1, 'US'],
    [1, 'US$'],
    [1, 'ZZZ'], // well-formed but not a currency
    [1, 'XAU'], // gold: an ISO code, but not money we handle
    [1, 'HUF'], // special Stripe rules: deliberately unsupported
    [1, 'ISK'],
  ])('rejects money(%s, %j)', (amount, currency) => {
    expect(() => money(amount, currency)).toThrow(MoneyError);
  });

  it('normalizes Stripe lower-case currency', () => {
    expect(fromStripe(2000, 'usd')).toEqual({ amountCents: 2000, currency: 'USD' });
  });

  it('refuses to mix currencies', () => {
    expect(() => add(money(1, 'USD'), money(1, 'EUR'))).toThrow(/USD and EUR/);
    expect(() => compare(money(1, 'USD'), money(1, 'EUR'))).toThrow(MoneyError);
  });

  it('refuses to leave the safe-integer range', () => {
    expect(() => add(money(Number.MAX_SAFE_INTEGER, 'USD'), money(1, 'USD'))).toThrow(MoneyError);
  });

  it('sums a list in one currency, starting from zero', () => {
    expect(sum([money(1, 'USD'), money(2, 'USD')], 'USD')).toEqual(money(3, 'USD'));
    expect(sum([], 'JPY')).toEqual(money(0, 'JPY'));
  });

  it.each([
    ['USD', 2],
    ['EUR', 2],
    ['JPY', 0],
    ['KWD', 3],
    ['IDR', 2], // CLDR displays 0 decimals, but the minor unit is 2
    ['KRW', 0],
  ])('knows %s has %i minor-unit digits', (currency, digits) => {
    expect(minorUnitDigits(currency)).toBe(digits);
  });

  it.each([
    [123456, 'USD', '1234.56'],
    [5, 'USD', '0.05'],
    [-5, 'USD', '-0.05'],
    [0, 'USD', '0.00'],
    [500, 'JPY', '500'],
    [1234, 'KWD', '1.234'],
    [Number.MAX_SAFE_INTEGER, 'USD', '90071992547409.91'],
  ])('toDecimalString(%i %s) = %s', (cents, currency, expected) => {
    expect(toDecimalString(money(cents, currency))).toBe(expected);
  });

  it.each([
    [123456, 'USD', '$1,234.56'],
    [-5, 'USD', '-$0.05'],
    [500, 'JPY', '¥500'],
    [Number.MAX_SAFE_INTEGER, 'USD', '$90,071,992,547,409.91'],
    [123456, 'IDR', 'IDR 1,234.56'], // Intl alone would show "IDR 1,235": digits are pinned
    [1234, 'KWD', 'KWD 1.234'],
  ])('formatMoney(%i %s) = %s (exact, no float rounding)', (cents, currency, expected) => {
    // Intl separates a currency code from the number with a no-break space (U+00A0).
    expect(formatMoney(money(cents, currency)).replace(/\u00a0/g, ' ')).toBe(expected);
  });
});

const cents = fc.integer({ min: -(2 ** 50), max: 2 ** 50 });
const cur = fc.constantFrom(...Object.keys(MINOR_UNITS));

describe('money properties', () => {
  it('add and subtract are inverses; negate is an involution', () => {
    fc.assert(
      fc.property(cents, cents, cur, (a, b, c) => {
        const ma = money(a, c);
        const mb = money(b, c);
        expect(subtract(add(ma, mb), mb)).toEqual(ma);
        expect(negate(negate(ma))).toEqual(ma);
      }),
    );
  });

  it('toDecimalString round-trips exactly back to the same integer', () => {
    fc.assert(
      fc.property(fc.maxSafeInteger(), fc.boolean(), cur, (n, neg, c) => {
        const m = money(neg ? 0 - n : n, c);
        const digits = minorUnitDigits(c);
        const back = BigInt(toDecimalString(m).replace('.', ''));
        expect(back).toBe(BigInt(m.amountCents));
        expect(toDecimalString(m).split('.')[1]?.length ?? 0).toBe(digits);
      }),
    );
  });
});
