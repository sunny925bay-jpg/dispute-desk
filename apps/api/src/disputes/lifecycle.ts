import { setActor, type Actor, type Queryable } from '../db/pg.js';
import {
  disputeOpenedEntry,
  disputeWonEntry,
  evidenceSubmittedEntry,
  fundsWrittenOffEntry,
} from '../ledger/entries.js';
import { counteredFeeExpensed, insertJournalEntry } from '../ledger/repository.js';
import type { DisputeMoney } from '../ledger/types.js';

import type { DisputeStatus } from './state-machine.js';

export type { DisputeStatus };

export interface NewDispute {
  stripeDisputeId: string;
  stripeChargeId: string;
  amountCents: number;
  currency: string;
  reason: string;
  evidenceDueBy: Date | null;
}

/**
 * Phase 1 write path: one state change plus its ledger entry. Every function must be called
 * inside a transaction; legality, balance and consistency are enforced by the database (the
 * TypeScript state machine in phase 2 adds friendly pre-checks, not the guarantee).
 */
export async function openDispute(
  client: Queryable,
  input: NewDispute,
  fees: { receivedFeeCents: number; receivedFeeSource?: string },
  actor: Actor,
): Promise<number> {
  await setActor(client, actor);
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO disputes (stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason, evidence_due_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      input.stripeDisputeId,
      input.stripeChargeId,
      input.amountCents,
      input.currency,
      input.reason,
      input.evidenceDueBy,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('dispute insert returned no id');
  await insertJournalEntry(
    client,
    disputeOpenedEntry(
      { id, amountCents: input.amountCents, currency: input.currency },
      fees.receivedFeeCents,
      fees.receivedFeeSource,
    ),
  );
  return id;
}

export type TransitionRequest =
  | { to: 'evidence_due' }
  | { to: 'submitted'; counteredFeeCents: number; counteredFeeSource?: string }
  | { to: 'won' }
  | { to: 'lost' }
  | { to: 'expired' };

/**
 * Move a dispute to `request.to` and post the matching ledger entry. Locks the dispute row.
 * Requesting the status the dispute is already in is a no-op (returns `changed: false` and
 * writes nothing), so replayed events cannot double-post. Illegal transitions are rejected by
 * the database with SQLSTATE DD001.
 */
export async function transitionDispute(
  client: Queryable,
  disputeId: number,
  request: TransitionRequest,
  actor: Actor,
): Promise<{ changed: boolean }> {
  const { rows } = await client.query<DisputeMoney & { status: DisputeStatus }>(
    `SELECT id, status, amount_cents AS "amountCents", currency
       FROM disputes WHERE id = $1 FOR UPDATE`,
    [disputeId],
  );
  const dispute = rows[0];
  if (!dispute) throw new Error(`dispute ${disputeId} not found`);
  if (dispute.status === request.to) return { changed: false };

  await setActor(client, actor);
  await client.query('UPDATE disputes SET status = $2 WHERE id = $1', [disputeId, request.to]);

  switch (request.to) {
    case 'evidence_due':
      break;
    case 'submitted': {
      const entry = evidenceSubmittedEntry(
        dispute,
        request.counteredFeeCents,
        request.counteredFeeSource,
      );
      if (entry) await insertJournalEntry(client, entry);
      break;
    }
    case 'won':
      await insertJournalEntry(
        client,
        disputeWonEntry(dispute, await counteredFeeExpensed(client, disputeId)),
      );
      break;
    case 'lost':
    case 'expired':
      await insertJournalEntry(client, fundsWrittenOffEntry(dispute));
      break;
  }
  return { changed: true };
}
