import fc from 'fast-check';
import type { DisputeStatus } from '../../src/disputes/lifecycle.js';
import type { AccountCode } from '../../src/ledger/types.js';

/**
 * An independent reference model of the dispute lifecycle and its expected money, written
 * directly from the spec and ADR-002 rather than from the implementation.
 */

export const ALL_STATUSES: readonly DisputeStatus[] = [
  'opened',
  'evidence_due',
  'submitted',
  'won',
  'lost',
  'expired',
];

const LEGAL: ReadonlySet<string> = new Set([
  'opened->evidence_due',
  'evidence_due->submitted',
  'submitted->won',
  'submitted->lost',
  'opened->expired',
  'evidence_due->expired',
]);

export function isLegal(from: DisputeStatus, to: DisputeStatus): boolean {
  return LEGAL.has(`${from}->${to}`);
}

/** Every maximal legal path from `opened`. Any prefix of one of these is a legal history. */
export const MAXIMAL_PATHS: readonly (readonly DisputeStatus[])[] = [
  ['expired'],
  ['evidence_due', 'expired'],
  ['evidence_due', 'submitted', 'won'],
  ['evidence_due', 'submitted', 'lost'],
];

/** Arbitrary legal history: the statuses visited after `opened`, possibly empty. */
export const legalPathArb: fc.Arbitrary<DisputeStatus[]> = fc
  .constantFrom(...MAXIMAL_PATHS)
  .chain((p) => fc.integer({ min: 0, max: p.length }).map((n) => p.slice(0, n)));

export const currencyArb = fc.constantFrom('USD', 'EUR', 'GBP', 'JPY');

export interface DisputeScenario {
  amountCents: number;
  currency: string;
  receivedFeeCents: number;
  counteredFeeCents: number;
}

export const scenarioArb: fc.Arbitrary<DisputeScenario> = fc.record({
  amountCents: fc.integer({ min: 1, max: 1_000_000_000_00 }),
  currency: currencyArb,
  // Zero fees are included on purpose: they must produce no fee postings at all.
  receivedFeeCents: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 100_00 })),
  counteredFeeCents: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 100_00 })),
});

/** Lifecycle-only model: refunds are covered by their own tests. */
export type Balances = Record<Exclude<AccountCode, 'customer_refunds'>, number>;

/** Expected per-account net (debit positive) for one dispute that has reached `status`. */
export function expectedBalances(s: DisputeScenario, visited: readonly DisputeStatus[]): Balances {
  const status = visited.at(-1) ?? 'opened';
  const submitted = visited.includes('submitted');
  const settled = status === 'won' || status === 'lost' || status === 'expired';
  const counteredKept = submitted && status !== 'won' ? s.counteredFeeCents : 0;
  const fees = s.receivedFeeCents + counteredKept;
  const held = settled ? 0 : s.amountCents;
  const losses = status === 'lost' || status === 'expired' ? s.amountCents : 0;
  return {
    disputed_funds_held: held,
    dispute_fees: fees,
    dispute_losses: losses,
    // `0 - x` rather than `-x` so an all-zero dispute yields +0, not -0.
    merchant_balance: 0 - (held + fees + losses),
  };
}
