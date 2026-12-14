import { describe, expect, it } from 'vitest';
import {
  MissingFeeDefaultError,
  parseFeeDefaults,
  resolveCounteredFee,
  resolveReceivedFee,
  type StripeBalanceTransactionFees,
} from '../../src/ledger/fees.js';

// Deliberately unusual numbers: these are test fixtures, not real Stripe prices.
const defaults = parseFeeDefaults('{"USD":{"received":1111,"countered":2222}}');

describe('parseFeeDefaults', () => {
  it('parses per-currency integer defaults', () => {
    expect(defaults).toEqual({ USD: { received: 1111, countered: 2222 } });
  });

  it.each([
    ['not json', /not valid JSON/],
    ['{"usd":{"received":1,"countered":1}}', /upper-case/],
    ['{"USD":{"received":1.5,"countered":1}}', /invalid/],
    ['{"USD":{"received":-1,"countered":1}}', /invalid/],
    ['{"USD":{"received":1}}', /invalid/],
  ])('rejects %j', (json, msg) => {
    expect(() => parseFeeDefaults(json)).toThrow(msg);
  });
});

const bt = (over: Partial<StripeBalanceTransactionFees> = {}): StripeBalanceTransactionFees => ({
  currency: 'usd',
  fee: 1500,
  fee_details: [{ amount: 1500, currency: 'usd', description: 'Dispute fee', type: 'stripe_fee' }],
  ...over,
});

describe('resolveReceivedFee', () => {
  it('prefers the fee on the first balance transaction in the payload', () => {
    expect(resolveReceivedFee([bt()], 'USD', defaults)).toEqual({
      cents: 1500,
      source: 'stripe_payload',
    });
  });

  it('accepts a zero fee from the payload', () => {
    expect(resolveReceivedFee([bt({ fee: 0 })], 'USD', defaults)).toEqual({
      cents: 0,
      source: 'stripe_payload',
    });
  });

  it.each([
    ['no balance transactions', undefined],
    ['an empty list', []],
    ['a settlement-currency transaction', [bt({ currency: 'eur' })]],
    ['a negative fee', [bt({ fee: -1 })]],
    ['a fractional fee', [bt({ fee: 1.5 })]],
  ])('falls back to the configured default for %s, and says so', (_label, txs) => {
    expect(resolveReceivedFee(txs, 'USD', defaults)).toEqual({
      cents: 1111,
      source: 'configured_default',
    });
  });

  it('fails loudly when there is neither a payload fee nor a default', () => {
    expect(() => resolveReceivedFee([], 'GBP', defaults)).toThrow(MissingFeeDefaultError);
  });
});

describe('resolveCounteredFee', () => {
  it('uses a fee detail that explicitly describes a countered fee', () => {
    const txs = [
      bt(),
      bt({
        fee: 1500,
        fee_details: [{ amount: 1500, currency: 'usd', description: 'Dispute countered fee' }],
      }),
    ];
    expect(resolveCounteredFee(txs, 'USD', defaults)).toEqual({
      cents: 1500,
      source: 'stripe_payload',
    });
  });

  it('does not mistake the received fee for the countered fee', () => {
    expect(resolveCounteredFee([bt()], 'USD', defaults)).toEqual({
      cents: 2222,
      source: 'configured_default',
    });
  });

  it('ignores a countered fee detail in another currency', () => {
    const txs = [
      bt({ fee_details: [{ amount: 900, currency: 'eur', description: 'counter fee' }] }),
    ];
    expect(resolveCounteredFee(txs, 'USD', defaults)).toEqual({
      cents: 2222,
      source: 'configured_default',
    });
  });

  it('fails loudly without a default', () => {
    expect(() => resolveCounteredFee(undefined, 'GBP', defaults)).toThrow(MissingFeeDefaultError);
  });
});
