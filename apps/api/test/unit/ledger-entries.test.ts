import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { DisputeStatus } from '../../src/disputes/lifecycle.js';
import {
  assertBalanced,
  disputeOpenedEntry,
  disputeWonEntry,
  evidenceSubmittedEntry,
  fundsWrittenOffEntry,
} from '../../src/ledger/entries.js';
import type { JournalEntryDraft } from '../../src/ledger/types.js';
import {
  expectedBalances,
  legalPathArb,
  scenarioArb,
  type DisputeScenario,
} from '../support/model.js';

const D = { id: 1, amountCents: 10_000, currency: 'USD' };

describe('dispute lifecycle entries (ADR-002)', () => {
  it('opened: holds the disputed amount and expenses the received fee', () => {
    expect(disputeOpenedEntry(D, 1_500).postings).toEqual([
      { account: 'disputed_funds_held', currency: 'USD', amountCents: 10_000 },
      { account: 'merchant_balance', currency: 'USD', amountCents: -10_000 },
      { account: 'dispute_fees', currency: 'USD', amountCents: 1_500 },
      { account: 'merchant_balance', currency: 'USD', amountCents: -1_500 },
    ]);
  });

  it('opened with a zero received fee has no fee postings', () => {
    expect(disputeOpenedEntry(D, 0).postings.map((p) => p.account)).toEqual([
      'disputed_funds_held',
      'merchant_balance',
    ]);
  });

  it('submitted: expenses the countered fee; a zero fee produces no entry', () => {
    expect(evidenceSubmittedEntry(D, 1_500)?.postings).toEqual([
      { account: 'dispute_fees', currency: 'USD', amountCents: 1_500 },
      { account: 'merchant_balance', currency: 'USD', amountCents: -1_500 },
    ]);
    expect(evidenceSubmittedEntry(D, 0)).toBeNull();
  });

  it('won: releases held funds and returns only the countered fee', () => {
    expect(disputeWonEntry(D, 1_500).postings).toEqual([
      { account: 'merchant_balance', currency: 'USD', amountCents: 10_000 },
      { account: 'disputed_funds_held', currency: 'USD', amountCents: -10_000 },
      { account: 'merchant_balance', currency: 'USD', amountCents: 1_500 },
      { account: 'dispute_fees', currency: 'USD', amountCents: -1_500 },
    ]);
  });

  it('lost/expired: writes off held funds and touches no fee account', () => {
    expect(fundsWrittenOffEntry(D).postings).toEqual([
      { account: 'dispute_losses', currency: 'USD', amountCents: 10_000 },
      { account: 'disputed_funds_held', currency: 'USD', amountCents: -10_000 },
    ]);
  });

  it.each([
    ['fractional amount', { ...D, amountCents: 10.5 }, 0],
    ['zero amount', { ...D, amountCents: 0 }, 0],
    ['negative fee', D, -1],
    ['fractional fee', D, 0.1],
    ['unsafe amount', { ...D, amountCents: 2 ** 53 }, 0],
    ['lower-case currency', { ...D, currency: 'usd' }, 0],
  ])('rejects %s', (_label, dispute, fee) => {
    expect(() => disputeOpenedEntry(dispute, fee)).toThrow(RangeError);
  });

  it('assertBalanced rejects unbalanced, single-posting and cross-currency entries', () => {
    const base: JournalEntryDraft = {
      kind: 'adjustment',
      disputeId: null,
      description: 'x',
      postings: [],
    };
    const p = (currency: string, amountCents: number) => ({
      account: 'merchant_balance' as const,
      currency,
      amountCents,
    });
    expect(() => {
      assertBalanced({ ...base, postings: [p('USD', 1), p('USD', -2)] });
    }).toThrow(/unbalanced/);
    expect(() => {
      assertBalanced({ ...base, postings: [p('USD', 0)] });
    }).toThrow(/at least 2/);
    expect(() => {
      assertBalanced({ ...base, postings: [p('USD', 5), p('EUR', -5)] });
    }).toThrow(/unbalanced/);
    expect(() => {
      assertBalanced({ ...base, postings: [p('USD', 5), p('USD', -5)] });
    }).not.toThrow();
  });
});

/** Replays a legal path through the pure builders, the way the lifecycle service does. */
function entriesFor(s: DisputeScenario, path: readonly DisputeStatus[]): JournalEntryDraft[] {
  const d = { id: 1, amountCents: s.amountCents, currency: s.currency };
  const entries: JournalEntryDraft[] = [disputeOpenedEntry(d, s.receivedFeeCents)];
  let countered = 0;
  for (const to of path) {
    if (to === 'submitted') {
      const e = evidenceSubmittedEntry(d, s.counteredFeeCents);
      if (e) entries.push(e);
      countered = s.counteredFeeCents;
    } else if (to === 'won') entries.push(disputeWonEntry(d, countered));
    else if (to === 'lost' || to === 'expired') entries.push(fundsWrittenOffEntry(d));
  }
  return entries;
}

describe('ledger properties (pure)', () => {
  it('every entry of every legal history balances, and the trial balance nets to zero', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(scenarioArb, legalPathArb), { minLength: 1, maxLength: 20 }),
        (disputes) => {
          const trial = new Map<string, number>();
          for (const [s, path] of disputes) {
            for (const e of entriesFor(s, path)) {
              assertBalanced(e);
              for (const p of e.postings) {
                expect(Number.isSafeInteger(p.amountCents)).toBe(true);
                expect(p.amountCents).not.toBe(0);
                trial.set(p.currency, (trial.get(p.currency) ?? 0) + p.amountCents);
              }
            }
          }
          for (const net of trial.values()) expect(net).toBe(0);
        },
      ),
    );
  });

  it('matches the reference model, expensing each fee at most once and reversing it at most once', () => {
    fc.assert(
      fc.property(scenarioArb, legalPathArb, (s, path) => {
        const entries = entriesFor(s, path);
        const fees = entries.flatMap((e) =>
          e.postings
            .filter((p) => p.account === 'dispute_fees')
            .map((p) => ({ kind: e.kind, cents: p.amountCents })),
        );
        const receivedDebits = fees.filter((f) => f.kind === 'dispute_opened');
        const counteredDebits = fees.filter((f) => f.kind === 'evidence_submitted');
        const counteredCredits = fees.filter((f) => f.cents < 0);

        expect(receivedDebits.length).toBe(s.receivedFeeCents > 0 ? 1 : 0);
        expect(counteredDebits.length).toBeLessThanOrEqual(1);
        expect(counteredCredits.length).toBeLessThanOrEqual(1);
        // A reversal only ever returns a countered fee that was actually expensed, in full.
        if (counteredCredits[0]) {
          expect(counteredCredits[0].kind).toBe('dispute_won');
          expect(counteredCredits[0].cents).toBe(-(counteredDebits[0]?.cents ?? NaN));
        }
        // Expired never submitted evidence, so it never incurs a countered fee.
        if (path.at(-1) === 'expired') expect(counteredDebits).toHaveLength(0);

        const actual: Record<string, number> = {
          merchant_balance: 0,
          disputed_funds_held: 0,
          dispute_fees: 0,
          dispute_losses: 0,
        };
        for (const e of entries)
          for (const p of e.postings) actual[p.account] = (actual[p.account] ?? 0) + p.amountCents;
        expect(actual).toEqual(expectedBalances(s, path));
      }),
    );
  });
});
