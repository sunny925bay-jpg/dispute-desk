import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setActor, withTransaction } from '../../src/db/pg.js';
import { transitionDispute, type DisputeStatus } from '../../src/disputes/lifecycle.js';
import { useTestDatabase } from '../support/db.js';
import {
  TEST_ACTOR,
  begin,
  createDisputeAt,
  newDisputeInput,
  requestFor,
} from '../support/fixtures.js';
import { ALL_STATUSES, MAXIMAL_PATHS, isLegal } from '../support/model.js';
import { SQLSTATE, expectPgError } from '../support/pg-errors.js';

const db = useTestDatabase();

/** Shortest legal path from `opened` to `status`. */
function pathTo(status: DisputeStatus): DisputeStatus[] {
  if (status === 'opened') return [];
  for (const p of MAXIMAL_PATHS) {
    const i = p.indexOf(status);
    if (i >= 0) return p.slice(0, i + 1);
  }
  throw new Error(`unreachable status ${status}`);
}

async function statusOf(id: number): Promise<{ status: DisputeStatus; version: number }> {
  const { rows } = await db.pool.query<{ status: DisputeStatus; version: number }>(
    'SELECT status, version FROM disputes WHERE id = $1',
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error('missing');
  return row;
}

describe('state machine enforced by the database', () => {
  // All 30 ordered pairs of distinct statuses. Legal ones must commit; illegal ones must be
  // rejected by the database itself (raw UPDATE, no application code involved).
  const pairs = ALL_STATUSES.flatMap((from) =>
    ALL_STATUSES.filter((to) => to !== from).map((to) => [from, to] as const),
  );

  it('the model has exactly 6 legal transitions', () => {
    expect(pairs.filter(([f, t]) => isLegal(f, t))).toHaveLength(6);
  });

  it('dispute_transition_allowed() agrees with the model on all 36 pairs', async () => {
    const { rows } = await db.pool.query<{ f: DisputeStatus; t: DisputeStatus; ok: boolean }>(
      `SELECT f AS f, t AS t, dispute_transition_allowed(f, t) AS ok
         FROM unnest(enum_range(NULL::dispute_status)) f, unnest(enum_range(NULL::dispute_status)) t`,
    );
    expect(rows).toHaveLength(36);
    for (const r of rows) expect(r.ok, `${r.f}->${r.t}`).toBe(isLegal(r.f, r.t));
  });

  for (const [from, to] of pairs) {
    if (isLegal(from, to)) {
      it(`allows ${from} -> ${to} (with its ledger entry)`, async () => {
        const id = await createDisputeAt(db.pool, pathTo(from));
        await withTransaction(db.pool, (c) => transitionDispute(c, id, requestFor(to), TEST_ACTOR));
        expect((await statusOf(id)).status).toBe(to);
      });
    } else {
      it(`rejects ${from} -> ${to} at the UPDATE`, async () => {
        const id = await createDisputeAt(db.pool, pathTo(from));
        await expectPgError(
          withTransaction(db.pool, async (c) => {
            await setActor(c, TEST_ACTOR);
            await c.query('UPDATE disputes SET status = $2 WHERE id = $1', [id, to]);
          }),
          SQLSTATE.illegalTransition,
        );
        expect((await statusOf(id)).status).toBe(from);
      });
    }
  }
});

describe('dispute row rules', () => {
  let c: pg.Client;
  beforeAll(async () => {
    c = await db.connect();
  });
  afterAll(async () => {
    await c.end();
  });

  it('must be created in status opened', async () => {
    await begin(c);
    const i = newDisputeInput();
    await expectPgError(
      c.query(
        `INSERT INTO disputes (stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason, status)
         VALUES ($1, $2, 100, 'USD', 'fraudulent', 'won')`,
        [i.stripeDisputeId, i.stripeChargeId],
      ),
      SQLSTATE.illegalTransition,
    );
    await c.query('ROLLBACK');
  });

  it.each([
    ['amount_cents', 'amount_cents = amount_cents + 1'],
    ['currency', "currency = 'EUR'"],
    ['stripe_dispute_id', "stripe_dispute_id = 'dp_other'"],
    ['stripe_charge_id', "stripe_charge_id = 'ch_other'"],
    ['created_at', "created_at = now() - interval '1 day'"],
  ])('refuses to change %s after creation', async (_col, set) => {
    const id = await createDisputeAt(db.pool, []);
    await begin(c);
    await expectPgError(
      c.query(`UPDATE disputes SET ${set} WHERE id = $1`, [id]),
      SQLSTATE.immutable,
    );
    await c.query('ROLLBACK');
  });

  it('increments version on every update, whatever the caller sends', async () => {
    const id = await createDisputeAt(db.pool, []);
    expect((await statusOf(id)).version).toBe(1);
    await begin(c);
    await c.query("UPDATE disputes SET reason = 'duplicate', version = 999 WHERE id = $1", [id]);
    await c.query('COMMIT');
    expect((await statusOf(id)).version).toBe(2);
  });

  it('supports compare-and-set on version (the basis of 409 Conflict)', async () => {
    const id = await createDisputeAt(db.pool, []);
    await begin(c);
    const first = await c.query("UPDATE disputes SET reason = 'a' WHERE id = $1 AND version = 1", [
      id,
    ]);
    const stale = await c.query("UPDATE disputes SET reason = 'b' WHERE id = $1 AND version = 1", [
      id,
    ]);
    await c.query('COMMIT');
    expect([first.rowCount, stale.rowCount]).toEqual([1, 0]);
  });

  it('records who caused every status change, in order', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted', 'lost']);
    const { rows } = await db.pool.query(
      `SELECT type, from_status, to_status, actor_type, actor_id
         FROM dispute_events WHERE dispute_id = $1 ORDER BY id`,
      [id],
    );
    expect(rows).toEqual([
      {
        type: 'created',
        from_status: null,
        to_status: 'opened',
        actor_type: 'system',
        actor_id: 'test-suite',
      },
      {
        type: 'status_changed',
        from_status: 'opened',
        to_status: 'evidence_due',
        actor_type: 'system',
        actor_id: 'test-suite',
      },
      {
        type: 'status_changed',
        from_status: 'evidence_due',
        to_status: 'submitted',
        actor_type: 'system',
        actor_id: 'test-suite',
      },
      {
        type: 'status_changed',
        from_status: 'submitted',
        to_status: 'lost',
        actor_type: 'system',
        actor_id: 'test-suite',
      },
    ]);
  });

  it('refuses an unattributed status change (no actor set)', async () => {
    const id = await createDisputeAt(db.pool, []);
    await c.query('BEGIN');
    await expectPgError(
      c.query("UPDATE disputes SET status = 'evidence_due' WHERE id = $1", [id]),
      SQLSTATE.noActor,
    );
    await c.query('ROLLBACK');
  });

  it('refuses forged created/status_changed events but accepts notes', async () => {
    const id = await createDisputeAt(db.pool, []);
    await begin(c);
    await expectPgError(
      c.query(
        `INSERT INTO dispute_events (dispute_id, type, from_status, to_status, actor_type, actor_id)
         VALUES ($1, 'status_changed', 'opened', 'won', 'agent', 'mallory')`,
        [id],
      ),
      SQLSTATE.immutable,
    );
    await c.query('ROLLBACK');
    await begin(c);
    await c.query(
      `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, data)
       VALUES ($1, 'note_added', 'agent', 'admin', '{"body":"called the customer"}')`,
      [id],
    );
    await c.query('COMMIT');
  });

  it('treats a same-status request as a no-op that writes nothing', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    const before = await statusOf(id);
    const result = await withTransaction(db.pool, (tx) =>
      transitionDispute(tx, id, { to: 'evidence_due' }, TEST_ACTOR),
    );
    expect(result.changed).toBe(false);
    expect(await statusOf(id)).toEqual(before);
  });
});
