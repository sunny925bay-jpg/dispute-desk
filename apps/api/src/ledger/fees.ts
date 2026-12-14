import { z } from 'zod';
import { assertCurrency } from '../money.js';

/**
 * Where dispute fee amounts come from (ADR-002):
 *   1. the Stripe payload's balance-transaction fee details, when present and usable;
 *   2. otherwise a configured default per currency (DISPUTE_FEE_DEFAULTS).
 * The result always says which source was used, so a default can be flagged in the ledger.
 * No fee amount is ever hard-coded here.
 *
 * UNVERIFIED: the exact shape and timing of fee data in Stripe TEST-MODE payloads has not been
 * checked against real events (no test keys in this environment). The parsing below follows
 * Stripe's documented `balance_transactions[].fee` / `fee_details[]` fields and falls back to
 * the default whenever anything is missing or doubtful.
 */

const FeeDefaultsSchema = z.record(
  z.string(),
  z.strictObject({
    received: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    countered: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }),
);

export type FeeDefaults = z.infer<typeof FeeDefaultsSchema>;

/** Parse DISPUTE_FEE_DEFAULTS, e.g. `{"USD":{"received":1500,"countered":1500}}`. */
export function parseFeeDefaults(json: string): FeeDefaults {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('DISPUTE_FEE_DEFAULTS is not valid JSON');
  }
  if (typeof raw === 'object' && raw !== null) {
    const bad = Object.keys(raw).find((k) => !/^[A-Z]{3}$/.test(k));
    if (bad !== undefined) {
      throw new Error(
        `DISPUTE_FEE_DEFAULTS is invalid: currency keys must be upper-case ISO 4217 codes, got ${JSON.stringify(bad)}`,
      );
    }
  }
  const parsed = FeeDefaultsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `DISPUTE_FEE_DEFAULTS is invalid: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return parsed.data;
}

/** The subset of a Stripe balance transaction we read. */
export interface StripeBalanceTransactionFees {
  currency: string;
  fee: number;
  fee_details?:
    | {
        amount: number;
        currency: string;
        description?: string | null | undefined;
        type?: string | undefined;
      }[]
    | undefined;
}

/**
 * `not_charged`: no fee applies (e.g. Stripe reports `won` with no evidence ever submitted, so
 * the dispute was never countered).
 */
export type FeeSource = 'stripe_payload' | 'configured_default' | 'not_charged';

export interface ResolvedFee {
  cents: number;
  source: FeeSource;
}

export class MissingFeeDefaultError extends Error {
  override name = 'MissingFeeDefaultError';
  constructor(readonly currency: string) {
    super(`no fee in the Stripe payload and no DISPUTE_FEE_DEFAULTS entry for ${currency}`);
  }
}

function fallback(
  defaults: FeeDefaults,
  currency: string,
  kind: 'received' | 'countered',
): ResolvedFee {
  const d = defaults[currency];
  // Fail loudly instead of silently recording a zero fee: the outbox retries and dead-letters.
  if (!d) throw new MissingFeeDefaultError(currency);
  return { cents: d[kind], source: 'configured_default' };
}

const isCents = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

function usableFee(bt: StripeBalanceTransactionFees, currency: string): number | null {
  // A balance transaction in another (settlement) currency cannot be posted against a dispute
  // in `currency` without FX, which this ledger does not model.
  if (bt.currency.toUpperCase() !== currency) return null;
  // Prefer the itemized Stripe fee (excludes e.g. tax on the fee, which is not a dispute fee).
  const stripeFees = (bt.fee_details ?? []).filter((d) => d.type === 'stripe_fee');
  if (stripeFees.length > 0) {
    if (stripeFees.some((d) => d.currency.toUpperCase() !== currency || !isCents(d.amount)))
      return null;
    return stripeFees.reduce((acc, d) => acc + d.amount, 0);
  }
  return isCents(bt.fee) ? bt.fee : null;
}

/**
 * Received fee: Stripe records it as the fee on the balance transaction created when the dispute
 * opens (the first element of `balance_transactions`).
 */
export function resolveReceivedFee(
  balanceTransactions: readonly StripeBalanceTransactionFees[] | undefined,
  currency: string,
  defaults: FeeDefaults,
): ResolvedFee {
  assertCurrency(currency);
  const first = balanceTransactions?.[0];
  const fee = first ? usableFee(first, currency) : null;
  return fee === null
    ? fallback(defaults, currency, 'received')
    : { cents: fee, source: 'stripe_payload' };
}

/**
 * Countered fee: taken from the payload only when a fee detail explicitly describes itself as a
 * "countered fee" (and not a refund/reversal/return of one). Otherwise (including whenever an agent marks evidence submitted in this
 * app, which has no Stripe payload) the configured default is used.
 */
export function resolveCounteredFee(
  balanceTransactions: readonly StripeBalanceTransactionFees[] | undefined,
  currency: string,
  defaults: FeeDefaults,
): ResolvedFee {
  assertCurrency(currency);
  for (const bt of balanceTransactions ?? []) {
    for (const d of bt.fee_details ?? []) {
      if (
        /\bcountered fee\b/i.test(d.description ?? '') &&
        !/refund|revers|return/i.test(d.description ?? '') &&
        d.currency.toUpperCase() === currency &&
        isCents(d.amount)
      ) {
        return { cents: d.amount, source: 'stripe_payload' };
      }
    }
  }
  return fallback(defaults, currency, 'countered');
}
