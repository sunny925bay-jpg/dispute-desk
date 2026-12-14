import type pg from 'pg';
import { setActor, withTransaction, type Actor, type Queryable } from '../db/pg.js';
import { partialRefundEntry } from '../ledger/entries.js';
import { resolveCounteredFee, type FeeDefaults } from '../ledger/fees.js';
import { insertJournalEntry } from '../ledger/repository.js';
import { NotFoundError, RefundError, VersionConflictError } from './errors.js';
import { transitionDispute } from './lifecycle.js';
import { REFUNDABLE_STATUSES } from './queries.js';
import { assertTransition, type DisputeStatus } from './state-machine.js';

interface Locked {
  id: number;
  status: DisputeStatus;
  amountCents: number;
  currency: string;
  version: number;
}

/**
 * Lock the case and check the caller's version (optimistic concurrency). The row lock makes the
 * check-then-write atomic; a stale version is a 409 for the client to refetch and retry.
 */
async function lockAtVersion(
  client: Queryable,
  id: number,
  expectedVersion: number,
): Promise<Locked> {
  const { rows } = await client.query<Locked>(
    `SELECT id, status, amount_cents AS "amountCents", currency, version
       FROM disputes WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError(`dispute ${id} not found`);
  if (row.version !== expectedVersion) throw new VersionConflictError(expectedVersion, row.version);
  return row;
}

/** Agent marks evidence submitted. The countered fee comes from config (no Stripe payload here). */
export async function submitEvidence(
  pool: pg.Pool,
  id: number,
  expectedVersion: number,
  actor: Actor,
  feeDefaults: FeeDefaults,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const d = await lockAtVersion(client, id, expectedVersion);
    assertTransition(d.status, 'submitted'); // friendly 422; the database enforces it too
    const fee = resolveCounteredFee(undefined, d.currency, feeDefaults);
    await transitionDispute(
      client,
      id,
      { to: 'submitted', counteredFeeCents: fee.cents, counteredFeeSource: fee.source },
      actor,
    );
  });
}

/**
 * Record a partial refund to the cardholder (ADR-015). The cap (total refunds <= disputed
 * amount) and the allowed statuses are enforced by the database; the checks here only produce
 * clearer errors.
 */
export async function issuePartialRefund(
  pool: pg.Pool,
  id: number,
  expectedVersion: number,
  amountCents: number,
  note: string,
  actor: Actor,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const d = await lockAtVersion(client, id, expectedVersion);
    if (!REFUNDABLE_STATUSES.includes(d.status)) {
      throw new RefundError('refund_not_allowed', `cannot refund a dispute that is ${d.status}`);
    }
    const { rows } = await client.query<{ refunded: number }>(
      `SELECT coalesce(sum(p.amount_cents), 0)::bigint AS refunded
         FROM postings p JOIN journal_entries j ON j.id = p.journal_entry_id
         JOIN ledger_accounts a ON a.id = p.account_id
        WHERE j.dispute_id = $1 AND a.code = 'customer_refunds'`,
      [id],
    );
    const remaining = d.amountCents - (rows[0]?.refunded ?? 0);
    if (amountCents > remaining) {
      throw new RefundError(
        'refund_exceeds_remaining',
        `refund of ${amountCents} exceeds the remaining ${remaining}`,
      );
    }
    await setActor(client, actor);
    await client.query('UPDATE disputes SET updated_at = now() WHERE id = $1', [id]); // bumps version
    await insertJournalEntry(
      client,
      partialRefundEntry(
        { id, amountCents: d.amountCents, currency: d.currency },
        amountCents,
        note,
      ),
    );
    await client.query(
      `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, data)
       VALUES ($1, 'refund_issued', $2, $3,
               jsonb_build_object('amountCents', $4::bigint, 'currency', $5::text, 'note', $6::text))`,
      [id, actor.type, actor.id, amountCents, d.currency, note],
    );
  });
}

export async function addNote(
  pool: pg.Pool,
  id: number,
  body: string,
  actor: Actor,
): Promise<{ id: number }> {
  return withTransaction(pool, async (client) => {
    const exists = await client.query('SELECT 1 FROM disputes WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new NotFoundError(`dispute ${id} not found`);
    await setActor(client, actor);
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, data)
       VALUES ($1, 'note_added', $2, $3, jsonb_build_object('body', $4::text)) RETURNING id`,
      [id, actor.type, actor.id, body],
    );
    const row = rows[0];
    if (!row) throw new Error('note insert returned no id');
    return row;
  });
}
