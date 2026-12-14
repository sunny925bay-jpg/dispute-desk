import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Actor, Queryable } from '../../src/db/pg.js';
import { setActor, withTransaction } from '../../src/db/pg.js';
import {
  openDispute,
  transitionDispute,
  type DisputeStatus,
  type NewDispute,
  type TransitionRequest,
} from '../../src/disputes/lifecycle.js';

export const TEST_ACTOR: Actor = { type: 'system', id: 'test-suite' };

export function uniqueSuffix(): string {
  return randomBytes(6).toString('hex');
}

export function newDisputeInput(overrides: Partial<NewDispute> = {}): NewDispute {
  const s = uniqueSuffix();
  return {
    stripeDisputeId: `dp_test${s}`,
    stripeChargeId: `ch_test${s}`,
    amountCents: 10_000,
    currency: 'USD',
    reason: 'fraudulent',
    evidenceDueBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    ...overrides,
  };
}

export function requestFor(to: DisputeStatus, counteredFeeCents = 1_500): TransitionRequest {
  if (to === 'opened') throw new Error('cannot transition to opened');
  return to === 'submitted' ? { to, counteredFeeCents } : { to };
}

/** Create a dispute and walk it along `path` (legal steps), one committed transaction each. */
export async function createDisputeAt(
  pool: pg.Pool,
  path: readonly DisputeStatus[],
  opts: { input?: Partial<NewDispute>; receivedFeeCents?: number; counteredFeeCents?: number } = {},
): Promise<number> {
  const id = await withTransaction(pool, (c) =>
    openDispute(
      c,
      newDisputeInput(opts.input),
      { receivedFeeCents: opts.receivedFeeCents ?? 1_500 },
      TEST_ACTOR,
    ),
  );
  for (const to of path) {
    await withTransaction(pool, (c) =>
      transitionDispute(c, id, requestFor(to, opts.counteredFeeCents), TEST_ACTOR),
    );
  }
  return id;
}

/**
 * Insert a journal entry with raw SQL, bypassing the TypeScript balance pre-check, so tests can
 * prove the DATABASE rejects bad entries. Postings: [accountCode, currency, signedCents].
 */
export async function insertRawEntry(
  client: Queryable,
  entry: {
    kind: string;
    disputeId?: number | null;
    description?: string;
    reversalOf?: number | null;
    postings: [string, string, number][];
  },
): Promise<number> {
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO journal_entries (kind, dispute_id, description, reversal_of)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [entry.kind, entry.disputeId ?? null, entry.description ?? 'test', entry.reversalOf ?? null],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no id');
  for (const [code, currency, cents] of entry.postings) {
    await client.query(
      `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
       SELECT $1, id, $2, $3 FROM ledger_accounts WHERE code = $4`,
      [id, currency, cents, code],
    );
  }
  return id;
}

/** Begin a transaction on a dedicated client with the test actor set. */
export async function begin(client: pg.ClientBase): Promise<void> {
  await client.query('BEGIN');
  await setActor(client, TEST_ACTOR);
}

/** Per-account net for one dispute's entries. */
export async function disputeBalances(
  client: Queryable,
  disputeId: number,
): Promise<Record<string, number>> {
  const { rows } = await client.query<{ code: string; net: number }>(
    `SELECT a.code, sum(p.amount_cents)::bigint AS net
       FROM postings p
       JOIN journal_entries j ON j.id = p.journal_entry_id
       JOIN ledger_accounts a ON a.id = p.account_id
      WHERE j.dispute_id = $1
      GROUP BY a.code`,
    [disputeId],
  );
  const out: Record<string, number> = {
    merchant_balance: 0,
    disputed_funds_held: 0,
    dispute_fees: 0,
    dispute_losses: 0,
  };
  for (const r of rows) out[r.code] = r.net;
  return out;
}
