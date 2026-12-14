import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DISPUTE_STATUSES,
  canTransition,
  isTerminal,
  type DisputeStatus,
} from '../../src/disputes/state-machine.js';
import {
  hasUsableDeadline,
  mapStripeDisputeStatus,
  planFromStripe,
  type StripeDisputeFacts,
  type TransitionPlan,
} from '../../src/stripe/dispute-status.js';

const DUE = new Date('2027-01-01T00:00:00Z');
const facts = (status: string, over: Partial<StripeDisputeFacts> = {}): StripeDisputeFacts => ({
  status,
  evidenceDueBy: DUE,
  submissionCount: 0,
  ...over,
});

// ---------------------------------------------------------------------------------------------
// Independent oracle, written out by hand from ADR-003/004/009/010 (not derived from the code).
// ---------------------------------------------------------------------------------------------

/** States strictly ahead of each state (reachable by legal forward steps). */
const AHEAD: Record<DisputeStatus, DisputeStatus[]> = {
  opened: ['evidence_due', 'submitted', 'won', 'lost', 'expired'],
  evidence_due: ['submitted', 'won', 'lost', 'expired'],
  submitted: ['won', 'lost'],
  won: [],
  lost: [],
  expired: [],
};
/** States strictly behind each state. */
const BEHIND: Record<DisputeStatus, DisputeStatus[]> = {
  opened: [],
  evidence_due: ['opened'],
  submitted: ['opened', 'evidence_due'],
  won: ['opened', 'evidence_due', 'submitted'],
  lost: ['opened', 'evidence_due', 'submitted'],
  expired: ['opened', 'evidence_due'],
};
/** Shortest forward paths, by hand. */
const PATH: Record<string, DisputeStatus[]> = {
  'opened->evidence_due': ['evidence_due'],
  'opened->submitted': ['evidence_due', 'submitted'],
  'opened->won': ['evidence_due', 'submitted', 'won'],
  'opened->lost': ['evidence_due', 'submitted', 'lost'],
  'opened->expired': ['expired'],
  'evidence_due->submitted': ['submitted'],
  'evidence_due->won': ['submitted', 'won'],
  'evidence_due->lost': ['submitted', 'lost'],
  'evidence_due->expired': ['expired'],
  'submitted->won': ['won'],
  'submitted->lost': ['lost'],
};

const STRIPE_STATUSES = [
  'needs_response',
  'under_review',
  'won',
  'lost',
  'warning_needs_response',
  'warning_under_review',
  'warning_closed',
  'prevented',
  'appeal_needs_response',
  'appeal_under_review',
  'some_future_status',
] as const;

function oracle(
  status: string,
  due: boolean,
  sub: number,
  current: DisputeStatus | null,
): TransitionPlan {
  if (status.startsWith('warning_')) return { kind: 'ignore', reason: 'inquiry_out_of_scope' };
  let target: DisputeStatus;
  if (status === 'needs_response') target = due ? 'evidence_due' : 'opened';
  else if (status === 'under_review') target = 'submitted';
  else if (status === 'won') target = 'won';
  else if (status === 'lost')
    target = current === 'submitted' || current === 'lost' || sub > 0 ? 'lost' : 'expired';
  else return { kind: 'conflict', reason: 'unsupported_stripe_status' };

  const from = current ?? 'opened';
  if (target === from) return { kind: 'steps', steps: [], counteredFeeCharged: true };
  if (AHEAD[from].includes(target)) {
    const steps = PATH[`${from}->${target}`] ?? [];
    const charged = !(target === 'won' && sub === 0 && steps.includes('submitted'));
    return { kind: 'steps', steps, counteredFeeCharged: charged };
  }
  if (BEHIND[from].includes(target)) return { kind: 'ignore', reason: 'stale' };
  return { kind: 'conflict', reason: 'outcome_conflict', target };
}

describe('planFromStripe: every Stripe status × every local state × deadline × submissions', () => {
  const currents: (DisputeStatus | null)[] = [null, ...DISPUTE_STATUSES];
  const cases = STRIPE_STATUSES.flatMap((status) =>
    currents.flatMap((current) =>
      [true, false].flatMap((due) => [0, 1].map((sub) => ({ status, current, due, sub }))),
    ),
  );

  it('covers 11 statuses × 7 states × 2 × 2 = 308 combinations', () => {
    expect(cases).toHaveLength(308);
  });

  for (const { status, current, due, sub } of cases) {
    it(`${status} | current=${current ?? 'none'} | due=${due} | submissions=${sub}`, () => {
      const f = facts(status, { evidenceDueBy: due ? DUE : null, submissionCount: sub });
      expect(planFromStripe(f, current)).toEqual(oracle(status, due, sub, current));
    });
  }
});

describe('notable cases, spelled out', () => {
  it('ADR-003: a late Stripe lost after the sweeper expired the case is a no-op', () => {
    expect(planFromStripe(facts('lost'), 'expired')).toEqual({
      kind: 'steps',
      steps: [],
      counteredFeeCharged: true,
    });
  });

  it('...but if Stripe says evidence WAS submitted for a case we expired, that is a conflict', () => {
    expect(planFromStripe(facts('lost', { submissionCount: 2 }), 'expired')).toEqual({
      kind: 'conflict',
      reason: 'outcome_conflict',
      target: 'lost',
    });
  });

  it('an appeal flipping lost to won is a conflict for a human, never silently "stale"', () => {
    expect(planFromStripe(facts('won'), 'lost')).toMatchObject({
      kind: 'conflict',
      reason: 'outcome_conflict',
    });
    expect(planFromStripe(facts('won'), 'expired')).toMatchObject({ kind: 'conflict' });
    expect(planFromStripe(facts('appeal_needs_response'), 'lost')).toEqual({
      kind: 'conflict',
      reason: 'unsupported_stripe_status',
    });
  });

  it('won with no evidence ever submitted walks through submitted but charges no countered fee', () => {
    expect(planFromStripe(facts('won', { submissionCount: 0 }), 'evidence_due')).toEqual({
      kind: 'steps',
      steps: ['submitted', 'won'],
      counteredFeeCharged: false,
    });
    expect(planFromStripe(facts('won', { submissionCount: 1 }), 'evidence_due')).toEqual({
      kind: 'steps',
      steps: ['submitted', 'won'],
      counteredFeeCharged: true,
    });
  });

  it('a replay of the current status is an empty plan', () => {
    expect(planFromStripe(facts('under_review'), 'submitted')).toEqual({
      kind: 'steps',
      steps: [],
      counteredFeeCharged: true,
    });
  });
});

describe('deadline and input guards', () => {
  it.each([
    ['null', null, false],
    ['epoch (Stripe due_by = 0: no response allowed)', new Date(0), false],
    ['invalid date', new Date(Number.NaN), false],
    ['a real date', DUE, true],
  ])('treats %s as usable=%s', (_label, date, usable) => {
    expect(hasUsableDeadline(date)).toBe(usable);
    expect(mapStripeDisputeStatus(facts('needs_response', { evidenceDueBy: date }), null)).toEqual({
      kind: 'target',
      target: usable ? 'evidence_due' : 'opened',
    });
  });

  it.each([Number.NaN, -1, 1.5])('rejects submissionCount %s', (n) => {
    expect(() =>
      mapStripeDisputeStatus(facts('lost', { submissionCount: n }), 'evidence_due'),
    ).toThrow(RangeError);
  });
});

const stripeStatusArb = fc.oneof(fc.constantFrom(...STRIPE_STATUSES), fc.string({ maxLength: 12 }));
const factsArb: fc.Arbitrary<StripeDisputeFacts> = fc.record({
  status: stripeStatusArb,
  evidenceDueBy: fc.option(fc.date(), { nil: null }),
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
          if (plan.kind !== 'steps') continue;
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
          if (plan.kind !== 'steps') continue;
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
