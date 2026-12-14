import { pathBetween, type DisputeStatus } from '../disputes/state-machine.js';

/**
 * THE mapping from Stripe dispute statuses to Dispute Desk states (spec: "one documented mapping
 * function"). See docs/ARCHITECTURE.md, "Stripe status mapping", and ADR-003/004/009/010.
 *
 * | Stripe status                              | Result                                          |
 * | ------------------------------------------ | ----------------------------------------------- |
 * | `needs_response`, no usable `due_by`       | target `opened`                                 |
 * | `needs_response`, with `due_by`            | target `evidence_due`                           |
 * | `under_review`                             | target `submitted`                              |
 * | `won`                                      | target `won`                                    |
 * | `lost`, evidence was submitted             | target `lost`                                   |
 * | `lost`, no evidence ever submitted         | target `expired` (ADR-003)                      |
 * | `warning_*` (inquiries)                    | ignored: out of scope (ADR-004)                 |
 * | `prevented`, `appeal_*`, anything else     | unsupported: needs a human (ADR-010)            |
 *
 * "Evidence was submitted" = our case is already `submitted` or `lost`, or Stripe reports
 * `evidence_details.submission_count > 0`.
 * A `due_by` of 0 means "the issuer does not allow a response" (Stripe's documented meaning), so
 * it is treated as "no deadline", as is a missing or invalid date.
 */

export interface StripeDisputeFacts {
  status: string;
  /** `evidence_details.due_by` as a Date, or null. Invalid dates and the epoch count as null. */
  evidenceDueBy: Date | null;
  /** `evidence_details.submission_count`; must be a non-negative integer. */
  submissionCount: number;
}

export type IgnoreReason = 'inquiry_out_of_scope' | 'stale';
export type ConflictReason = 'unsupported_stripe_status' | 'outcome_conflict';

export type StatusMapping =
  | { kind: 'target'; target: DisputeStatus }
  | { kind: 'ignore'; reason: 'inquiry_out_of_scope' }
  | { kind: 'conflict'; reason: 'unsupported_stripe_status' };

export function hasUsableDeadline(dueBy: Date | null): dueBy is Date {
  return dueBy !== null && !Number.isNaN(dueBy.getTime()) && dueBy.getTime() > 0;
}

export function mapStripeDisputeStatus(
  facts: StripeDisputeFacts,
  current: DisputeStatus | null,
): StatusMapping {
  if (!Number.isSafeInteger(facts.submissionCount) || facts.submissionCount < 0) {
    throw new RangeError(
      `submissionCount must be a non-negative integer, got ${facts.submissionCount}`,
    );
  }
  const s = facts.status;
  if (s.startsWith('warning_')) return { kind: 'ignore', reason: 'inquiry_out_of_scope' };
  switch (s) {
    case 'needs_response':
      return {
        kind: 'target',
        target: hasUsableDeadline(facts.evidenceDueBy) ? 'evidence_due' : 'opened',
      };
    case 'under_review':
      return { kind: 'target', target: 'submitted' };
    case 'won':
      return { kind: 'target', target: 'won' };
    case 'lost': {
      const submitted = current === 'submitted' || current === 'lost' || facts.submissionCount > 0;
      return { kind: 'target', target: submitted ? 'lost' : 'expired' };
    }
    default:
      // `prevented`, `appeal_needs_response`, `appeal_under_review`, and statuses Stripe adds later.
      return { kind: 'conflict', reason: 'unsupported_stripe_status' };
  }
}

export type TransitionPlan =
  | {
      kind: 'steps';
      steps: DisputeStatus[];
      /**
       * False when the plan walks through `submitted` only because the state machine requires it
       * (Stripe says `won` but no evidence was ever submitted, e.g. the cardholder withdrew):
       * no countered fee was actually charged, so none may be posted.
       */
      counteredFeeCharged: boolean;
    }
  | { kind: 'ignore'; reason: IgnoreReason }
  | { kind: 'conflict'; reason: ConflictReason; target?: DisputeStatus };

/**
 * What to do with a Stripe status for a case currently in `current` (`null` = no case yet; it
 * will be created in `opened`):
 *
 * - `steps`: the shortest legal FORWARD path to the target (possibly empty = already there).
 * - `ignore`/`stale`: the target is behind the current state (late, replayed or out-of-order
 *   event). Harmless; nothing changes.
 * - `conflict`: Stripe and the case disagree in a way no forward path can fix (e.g. Stripe says
 *   `won` for a case we wrote off, or evidence was submitted for a case we expired), or the
 *   status is unsupported. The case is left untouched and the event is dead-lettered for a human.
 */
export function planFromStripe(
  facts: StripeDisputeFacts,
  current: DisputeStatus | null,
): TransitionPlan {
  const mapping = mapStripeDisputeStatus(facts, current);
  if (mapping.kind !== 'target') return mapping;
  const from = current ?? 'opened';
  const steps = pathBetween(from, mapping.target);
  if (steps) {
    const counteredFeeCharged = !(
      mapping.target === 'won' &&
      facts.submissionCount === 0 &&
      steps.includes('submitted')
    );
    return { kind: 'steps', steps, counteredFeeCharged };
  }
  if (pathBetween(mapping.target, from)) return { kind: 'ignore', reason: 'stale' };
  return { kind: 'conflict', reason: 'outcome_conflict', target: mapping.target };
}
