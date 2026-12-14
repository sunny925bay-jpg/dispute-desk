import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseAmountToCents } from '../src/lib/amount';
import { fmt, toDecimalString, money } from '../src/lib/money';

describe('parseAmountToCents (no floats)', () => {
  it.each([
    ['12.34', 'USD', 1234],
    ['12', 'USD', 1200],
    ['12.5', 'USD', 1250],
    ['1,234.50', 'USD', 123_450],
    ['12,345,678', 'USD', 1_234_567_800],
    ['  7.01 ', 'USD', 701],
    ['0.01', 'USD', 1],
    ['500', 'JPY', 500],
    ['1.234', 'KWD', 1234],
    ['0.29', 'USD', 29], // 0.29 * 100 = 28.999999999999996 in floating point
  ])('%j %s -> %i', (input, currency, cents) => {
    expect(parseAmountToCents(input, currency)).toBe(cents);
  });

  it.each([
    ['', 'USD'],
    ['abc', 'USD'],
    ['12.345', 'USD'],
    ['-5', 'USD'],
    ['0', 'USD'],
    ['0.00', 'USD'],
    ['1e3', 'USD'],
    ['5.5', 'JPY'],
    ['99999999999999999', 'USD'],
    // European decimal commas are rejected, never read as thousands (review finding 5.1):
    ['1,50', 'EUR'],
    ['2,0', 'EUR'],
    ['1,2,3', 'USD'],
    ['12,34', 'USD'],
    ['1,23,456', 'USD'],
    [',100', 'USD'],
  ])('rejects %j in %s', (input, currency) => {
    expect(parseAmountToCents(input, currency)).toBeNull();
  });

  it('round-trips with the shared formatter for any amount', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2 ** 50 }),
        fc.constantFrom('USD', 'JPY', 'KWD'),
        (cents, cur) => {
          expect(parseAmountToCents(toDecimalString(money(cents, cur)), cur)).toBe(cents);
        },
      ),
    );
  });

  it('formats via the API module', () => {
    expect(fmt({ amountCents: 123456, currency: 'USD' })).toBe('$1,234.56');
  });
});
