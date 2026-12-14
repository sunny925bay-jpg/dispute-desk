import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DISPUTE_STATUSES,
  canTransition,
  isTerminal,
  type DisputeStatus,
} from '../../src/disputes/state-machine.js';
import {
  mapStripeDisputeStatus,
  planFromStripe,
  type StripeDisputeFacts,
} from '../../src/stripe/dispute-status.js';

const DUE = new Date('2027-01-01T00:00:00Z');
const facts = (status: string, over: Partial<StripeDisputeFacts> = {}): StripeDisputeFacts => ({
  status,
  evidenceDueBy: DUE,
  submissionCount: 0,
  ...over,
});

describe('mapStripeDisputeStatus (the one mapping function)', () => {
  it.each<[string, Partial<StripeDisputeFacts>, DisputeStatus | null, DisputeStatus]>([
    ['needs_response', {}, null, 'evidence_due'],
    ['needs_response', { evidenceDueBy: null }, null, 'opened'],
    ['under_review', {}, 'evidence_due', 'submitted'],
    ['won', {}, 'submitted', 'won'],
    ['lost', {}, 'submitted', 'lost'],
    ['lost', {}, 'evidence_due', 'expired'], // ADR-003: lost with no evidence -> expired
    ['lost', {}, 'opened', 'expired'],
    ['lost', {}, null, 'expired'],
    ['lost', { submissionCount: 1 }, 'evidence_due', 'lost'], // we missed under_review
    ['lost', {}, 'lost', 'lost'],
    ['lost', {}, 'expired', 'expired'], // sweeper got there first: stays expired
  ])('%s %j from %s -> %s', (status, over, current, target) => {
    expect(mapStripeDisputeStatus(facts(status, over), current)).toEqual({
      kind: 'target',
      target,
    });
  });

  it.each(['warning_needs_response', 'warning_under_review', 'warning_closed'])(
    'ignores inquiry status %s (ADR-004)',
    (status) => {
      expect(mapStripeDisputeStatus(facts(status), null)).toEqual({
        kind: 'ignore',
        reason: 'inquiry_out_of_scope',
      });
    },
  );

  it.each(['charge_refunded', 'prevented', '', 'WON'])('ignores unknown status %j', (status) => {
    expect(mapStripeDisputeStatus(facts(status), 'evidence_due')).toEqual({
      kind: 'ignore',
      reason: 'unknown_stripe_status',
    });
  });
});

describe('planFromStripe', () => {
  it('creates and walks forward through every intermediate state', () => {
    expect(planFromStripe(facts('won'), null)).toEqual({
      kind: 'steps',
      steps: ['evidence_due', 'submitted', 'won'],
    });
  });

  it('a late or replayed event is a no-op, never a backwards move', () => {
    expect(planFromStripe(facts('needs_response'), 'submitted')).toEqual({
      kind: 'ignore',
      reason: 'stale_or_unreachable',
    });
    expect(planFromStripe(facts('under_review'), 'submitted')).toEqual({
      kind: 'steps',
      steps: [],
    });
  });

  it('a late Stripe lost after the sweeper expired the case changes nothing (ADR-003)', () => {
    expect(planFromStripe(facts('lost'), 'expired')).toEqual({ kind: 'steps', steps: [] });
    // Even if Stripe claims evidence was submitted, an expired case cannot become lost.
    expect(planFromStripe(facts('lost', { submissionCount: 2 }), 'expired')).toEqual({
      kind: 'ignore',
      reason: 'stale_or_unreachable',
    });
  });
});

const stripeStatusArb = fc.oneof(
  fc.constantFrom(
    'needs_response',
    'under_review',
    'won',
    'lost',
    'warning_needs_response',
    'warning_under_review',
    'warning_closed',
  ),
  fc.string({ maxLength: 12 }),
);
const factsArb: fc.Arbitrary<StripeDisputeFacts> = fc.record({
  status: stripeStatusArb,
  evidenceDueBy: fc.option(fc.date({ noInvalidDate: true }), { nil: null }),
  submissionCount: fc.nat({ max: 3 }),
});
const RANK: Record<DisputeStatus, number> = {
  opened: 0,
  evidence_due: 1,
  expired: 2,
  submitted: 2,
  won: 3,
  lost: 3,
};

describe('property: random Stripe event sequences', () => {
  it('never produce an illegal transition, never move backwards, and terminal states stick', () => {
    fc.assert(
      fc.property(fc.array(factsArb, { maxLength: 30 }), (events) => {
        let current: DisputeStatus | null = null;
        for (const e of events) {
          const plan = planFromStripe(e, current);
          if (plan.kind === 'ignore') continue;
          let at: DisputeStatus = current ?? 'opened';
          for (const step of plan.steps) {
            expect(canTransition(at, step), `${at}->${step}`).toBe(true);
            expect(RANK[step]).toBeGreaterThan(RANK[at]);
            at = step;
          }
          if (current && isTerminal(current)) expect(at).toBe(current);
          current = at;
        }
        if (current) expect(DISPUTE_STATUSES).toContain(current);
      }),
      { numRuns: 500 },
    );
  });

  it('an expired case never acquires a countered fee step (no submitted after expired)', () => {
    fc.assert(
      fc.property(fc.array(factsArb, { maxLength: 30 }), (events) => {
        let current: DisputeStatus | null = null;
        let expired = false;
        for (const e of events) {
          const plan = planFromStripe(e, current);
          if (plan.kind === 'ignore') continue;
          for (const step of plan.steps) {
            if (expired) expect(step).not.toBe('submitted');
            if (step === 'expired') expired = true;
          }
          current = plan.steps.at(-1) ?? current ?? 'opened';
        }
      }),
      { numRuns: 500 },
    );
  });
});
