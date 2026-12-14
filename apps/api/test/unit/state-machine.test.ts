import { describe, expect, it } from 'vitest';
import {
  DISPUTE_STATUSES,
  IllegalTransitionError,
  assertTransition,
  canTransition,
  isTerminal,
  pathBetween,
  type DisputeStatus,
} from '../../src/disputes/state-machine.js';

// Written out by hand from the spec, independently of TRANSITIONS, so a typo there is caught.
const LEGAL = new Set([
  'opened->evidence_due',
  'evidence_due->submitted',
  'submitted->won',
  'submitted->lost',
  'opened->expired',
  'evidence_due->expired',
]);

const ALL_PAIRS = DISPUTE_STATUSES.flatMap((from) =>
  DISPUTE_STATUSES.map((to) => [from, to] as const),
);

describe('state machine', () => {
  it('covers all 36 ordered pairs, 6 of them legal', () => {
    expect(ALL_PAIRS).toHaveLength(36);
    expect(ALL_PAIRS.filter(([f, t]) => canTransition(f, t))).toHaveLength(6);
  });

  for (const [from, to] of ALL_PAIRS) {
    const legal = LEGAL.has(`${from}->${to}`);
    it(`${legal ? 'allows' : 'rejects'} ${from} -> ${to}`, () => {
      expect(canTransition(from, to)).toBe(legal);
      if (legal)
        expect(() => {
          assertTransition(from, to);
        }).not.toThrow();
      else {
        const err: unknown = (() => {
          try {
            assertTransition(from, to);
          } catch (e) {
            return e;
          }
          return undefined;
        })();
        expect(err).toBeInstanceOf(IllegalTransitionError);
        expect(err).toMatchObject({ code: 'DD001', from, to });
      }
    });
  }

  it('has exactly three terminal states', () => {
    expect(DISPUTE_STATUSES.filter(isTerminal)).toEqual(['won', 'lost', 'expired']);
  });

  it.each<[DisputeStatus, DisputeStatus, DisputeStatus[] | null]>([
    ['opened', 'opened', []],
    ['opened', 'won', ['evidence_due', 'submitted', 'won']],
    ['opened', 'lost', ['evidence_due', 'submitted', 'lost']],
    ['opened', 'expired', ['expired']],
    ['evidence_due', 'expired', ['expired']],
    ['submitted', 'expired', null],
    ['won', 'lost', null],
    ['evidence_due', 'opened', null],
    ['expired', 'lost', null],
  ])('pathBetween(%s, %s) = %j', (from, to, expected) => {
    expect(pathBetween(from, to)).toEqual(expected);
  });

  it('every path it returns consists of legal steps only', () => {
    for (const [from, to] of ALL_PAIRS) {
      const path = pathBetween(from, to);
      if (!path) continue;
      let at = from;
      for (const step of path) {
        expect(canTransition(at, step), `${at}->${step}`).toBe(true);
        at = step;
      }
      expect(at).toBe(to);
    }
  });
});
