import { setActor, type Actor, type Queryable } from '../db/pg.js';
import {
  resolveCounteredFee,
  resolveReceivedFee,
  type FeeDefaults,
  type FeeSource,
} from '../ledger/fees.js';
import { fromStripe } from '../money.js';
import { hasUsableDeadline, planFromStripe, type IgnoreReason } from '../stripe/dispute-status.js';
import { StripeDisputeSchema, chargeId, type StripeEvent } from '../stripe/events.js';
import { openDispute, transitionDispute, type DisputeStatus } from './lifecycle.js';

/** An error that retrying cannot fix (malformed payload): dead-letter immediately. */
export class PermanentProcessingError extends Error {
  override name = 'PermanentProcessingError';
}

export type ProcessOutcome =
  | {
      kind: 'applied';
      disputeId: number;
      created: boolean;
      steps: DisputeStatus[];
      feeSources: FeeSource[];
    }
  | { kind: 'ignored'; reason: IgnoreReason };

export interface ProcessDeps {
  feeDefaults: FeeDefaults;
}

/**
 * Apply one Stripe dispute event: create the case if needed, then walk the planned legal steps,
 * posting each step's ledger entry. Runs inside the caller's (outbox worker's) transaction, so
 * the state changes, the ledger entries and the outbox "processed" mark commit together.
 */
export async function processStripeDisputeEvent(
  client: Queryable,
  event: StripeEvent,
  deps: ProcessDeps,
): Promise<ProcessOutcome> {
  const parsed = StripeDisputeSchema.safeParse(event.data.object);
  if (!parsed.success) {
    throw new PermanentProcessingError(
      `event ${event.id}: data.object is not a usable dispute: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const d = parsed.data;
  const amount = fromStripe(d.amount, d.currency);
  const rawDue = d.evidence_details?.due_by;
  const dueBy = typeof rawDue === 'number' && rawDue > 0 ? new Date(rawDue * 1000) : null;
  const facts = {
    status: d.status,
    evidenceDueBy: dueBy,
    submissionCount: d.evidence_details?.submission_count ?? 0,
  };
  const actor: Actor = { type: 'stripe_webhook', id: event.id, cause: event.id };

  // Serialize all processing for this Stripe dispute (two workers may hold two of its events).
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [d.id]);

  const { rows } = await client.query<{
    id: number;
    status: DisputeStatus;
    evidence_due_by: Date | null;
  }>('SELECT id, status, evidence_due_by FROM disputes WHERE stripe_dispute_id = $1 FOR UPDATE', [
    d.id,
  ]);
  const existing = rows[0];
  const plan = planFromStripe(facts, existing?.status ?? null);
  if (plan.kind === 'ignore') return { kind: 'ignored', reason: plan.reason };
  if (plan.kind === 'conflict') {
    // Leave the case untouched; the outbox dead-letters this event for a human (ADR-010).
    const implied = plan.target ? `, implies ${plan.target}` : '';
    throw new PermanentProcessingError(
      `event ${event.id}: ${plan.reason} (Stripe status ${d.status}, case ${existing?.status ?? 'none'}${implied})`,
    );
  }

  const feeSources: FeeSource[] = [];
  let disputeId: number;
  if (existing) {
    disputeId = existing.id;
    // Stripe may move the deadline (e.g. after an extension). Only an event at least as new as
    // every event already applied to this dispute may change it, so a late, older event can
    // never move the deadline back (which could make the sweeper expire a case Stripe extended).
    // Stripe timestamps have 1 s resolution; on a tie, keep the later deadline.
    if (hasUsableDeadline(dueBy) && existing.evidence_due_by?.getTime() !== dueBy.getTime()) {
      const { rows: newest } = await client.query<{ at: Date | null }>(
        `SELECT max(stripe_created_at) AS at FROM webhook_events
          WHERE stripe_object_id = $1 AND processed_at IS NOT NULL`,
        [d.id],
      );
      const newestMs = newest[0]?.at?.getTime() ?? -Infinity;
      const eventMs = event.created * 1000;
      const later = existing.evidence_due_by === null || dueBy > existing.evidence_due_by;
      if (eventMs > newestMs || (eventMs === newestMs && later)) {
        await setActor(client, actor);
        await client.query('UPDATE disputes SET evidence_due_by = $2 WHERE id = $1', [
          disputeId,
          dueBy,
        ]);
      }
    }
  } else {
    const fee = resolveReceivedFee(d.balance_transactions, amount.currency, deps.feeDefaults);
    feeSources.push(fee.source);
    disputeId = await openDispute(
      client,
      {
        stripeDisputeId: d.id,
        stripeChargeId: chargeId(d),
        amountCents: amount.amountCents,
        currency: amount.currency,
        reason: d.reason,
        evidenceDueBy: dueBy,
      },
      { receivedFeeCents: fee.cents, receivedFeeSource: fee.source },
      actor,
    );
  }

  for (const step of plan.steps) {
    if (step === 'submitted') {
      const fee: { cents: number; source: FeeSource } = plan.counteredFeeCharged
        ? resolveCounteredFee(d.balance_transactions, amount.currency, deps.feeDefaults)
        : { cents: 0, source: 'not_charged' };
      feeSources.push(fee.source);
      await transitionDispute(
        client,
        disputeId,
        { to: 'submitted', counteredFeeCents: fee.cents, counteredFeeSource: fee.source },
        actor,
      );
    } else if (step !== 'opened') {
      await transitionDispute(client, disputeId, { to: step }, actor);
    }
  }
  return { kind: 'applied', disputeId, created: !existing, steps: plan.steps, feeSources };
}
