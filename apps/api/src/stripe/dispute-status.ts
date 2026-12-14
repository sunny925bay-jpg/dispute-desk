import { pathBetween, type DisputeStatus } from '../disputes/state-machine.js';

/**
 * THE mapping from Stripe dispute statuses to Dispute Desk states (spec: "one documented mapping
 * function"). See docs/ARCHITECTURE.md, "Stripe status mapping", and ADR-003/ADR-004/ADR-008.
 *
 * | Stripe status                          | Target state                                             |
 * | -------------------------------------- | -------------------------------------------------------- |
 * | `needs_response` without `due_by`      | `opened`                                                 |
 * | `needs_response` with `due_by`         | `evidence_due`                                           |
 * | `under_review`                         | `submitted`                                              |
 * | `won`                                  | `won`                                                    |
 * | `lost`, evidence was submitted         | `lost`                                                   |
 * | `lost`, no evidence ever submitted     | `expired` (ADR-003)                                      |
 * | `warning_*` (inquiries)                | ignored: out of scope (ADR-004)                          |
 * | anything else                          | ignored, logged (unknown or new Stripe status)           |
 *
 * "Evidence was submitted" means our case is already `submitted` (or `lost`), or Stripe reports
 * `evidence_details.submission_count > 0`.
 */

export interface StripeDisputeFacts {
  status: string;
  /** `evidence_details.due_by`, if Stripe gave one. */
  evidenceDueBy: Date | null;
  /** `evidence_details.submission_count` (0 if absent). */
  submissionCount: number;
}

export type StatusMapping =
  | { kind: 'target'; target: DisputeStatus }
  | { kind: 'ignore'; reason: 'inquiry_out_of_scope' | 'unknown_stripe_status' };

export function mapStripeDisputeStatus(
  facts: StripeDisputeFacts,
  current: DisputeStatus | null,
): StatusMapping {
  const s = facts.status;
  if (s.startsWith('warning_')) return { kind: 'ignore', reason: 'inquiry_out_of_scope' };
  switch (s) {
    case 'needs_response':
      return { kind: 'target', target: facts.evidenceDueBy ? 'evidence_due' : 'opened' };
    case 'under_review':
      return { kind: 'target', target: 'submitted' };
    case 'won':
      return { kind: 'target', target: 'won' };
    case 'lost': {
      const submitted = current === 'submitted' || current === 'lost' || facts.submissionCount > 0;
      return { kind: 'target', target: submitted ? 'lost' : 'expired' };
    }
    default:
      return { kind: 'ignore', reason: 'unknown_stripe_status' };
  }
}

export type TransitionPlan =
  | { kind: 'steps'; steps: DisputeStatus[] }
  | {
      kind: 'ignore';
      reason: 'inquiry_out_of_scope' | 'unknown_stripe_status' | 'stale_or_unreachable';
    };

/**
 * What to do with a Stripe status for a case currently in `current` (`null` = no case yet; it
 * will be created in `opened`). Only ever moves forward along legal transitions, so events that
 * arrive late or out of order can never move a case backwards: they become no-ops.
 */
export function planFromStripe(
  facts: StripeDisputeFacts,
  current: DisputeStatus | null,
): TransitionPlan {
  const mapping = mapStripeDisputeStatus(facts, current);
  if (mapping.kind === 'ignore') return mapping;
  const steps = pathBetween(current ?? 'opened', mapping.target);
  return steps ? { kind: 'steps', steps } : { kind: 'ignore', reason: 'stale_or_unreachable' };
}
