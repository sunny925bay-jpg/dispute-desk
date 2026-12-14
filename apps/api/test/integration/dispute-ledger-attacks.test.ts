import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setActor } from '../../src/db/pg.js';
import { useTestDatabase } from '../support/db.js';
import { TEST_ACTOR, begin, createDisputeAt, insertRawEntry } from '../support/fixtures.js';
import { SQLSTATE, expectPgError, pgCode } from '../support/pg-errors.js';

const db = useTestDatabase();

/**
 * Attacks found by the phase 1 independent review (see docs/DECISIONS.md, ADR-008). Each one
 * committed an inconsistent ledger against the original migrations; each must now be rejected.
 */

async function rejectedWith(work: () => Promise<unknown>, codes: string[]): Promise<void> {
  let caught: unknown;
  try {
    await work();
  } catch (e) {
    caught = e;
  }
  expect(caught, 'expected the write to be rejected').toBeDefined();
  expect(codes, String(caught)).toContain(pgCode(caught));
}

describe('review finding 1: SET CONSTRAINTS ALL IMMEDIATE cannot skip the consistency check', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  it('postings appended after the queued checks ran are still checked', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    await begin(c);
    await c.query("UPDATE disputes SET status = 'expired' WHERE id = $1", [id]);
    const entry = await insertRawEntry(c, {
      kind: 'funds_written_off',
      disputeId: id,
      postings: [
        ['dispute_losses', 'USD', 10_000],
        ['disputed_funds_held', 'USD', -10_000],
      ],
    });
    await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // queued checks run now, and pass
    await rejectedWith(async () => {
      // One multi-row statement: balanced, but re-holds funds and refunds fees.
      await c.query(
        `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
         SELECT $1, a.id, v.cur, v.amt
           FROM (VALUES ('disputed_funds_held', 'USD', 500), ('dispute_fees', 'USD', -500)) v(code, cur, amt)
           JOIN ledger_accounts a ON a.code = v.code`,
        [entry],
      );
      await c.query('COMMIT');
    }, [SQLSTATE.ledgerInconsistent]);
  });
});

describe('review finding 2: lifecycle entries cannot be reversed', () => {
  const cases = [
    { kind: 'dispute_opened', path: [] },
    { kind: 'evidence_submitted', path: ['evidence_due', 'submitted'] },
    { kind: 'dispute_won', path: ['evidence_due', 'submitted', 'won'] },
    { kind: 'funds_written_off', path: ['evidence_due', 'expired'] },
  ] as const;

  for (const { kind, path } of cases) {
    for (const linkToDispute of [true, false]) {
      it(`rejects reversing ${kind} (reversal ${linkToDispute ? 'linked to' : 'detached from'} the dispute)`, async () => {
        const id = await createDisputeAt(db.pool, path);
        const { rows } = await db.pool.query<{
          entry: number;
          code: string;
          currency: string;
          amount: number;
        }>(
          `SELECT j.id AS entry, a.code, p.currency, p.amount_cents AS amount
             FROM journal_entries j JOIN postings p ON p.journal_entry_id = j.id
             JOIN ledger_accounts a ON a.id = p.account_id
            WHERE j.dispute_id = $1 AND j.kind = $2`,
          [id, kind],
        );
        const original = rows[0]?.entry;
        expect(original).toBeDefined();
        const c = await db.connect();
        try {
          await rejectedWith(async () => {
            await begin(c);
            await insertRawEntry(c, {
              kind: 'reversal',
              disputeId: linkToDispute ? id : null,
              reversalOf: original ?? null,
              postings: rows.map((r) => [r.code, r.currency, 0 - r.amount]),
            });
            await c.query('COMMIT');
          }, [SQLSTATE.unbalanced, SQLSTATE.ledgerInconsistent]);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          await c.end();
        }
      });
    }
  }
});

describe('review finding 3: no write skew between an entry insert and a status change', () => {
  it('a status change waits for a concurrent entry insert, then sees it and is rejected', async () => {
    // Submitted with a zero countered fee: no evidence_submitted entry yet.
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      counteredFeeCents: 0,
    });
    const a = await db.connect();
    const b = await db.connect();
    try {
      await begin(a);
      await insertRawEntry(a, {
        kind: 'evidence_submitted',
        disputeId: id,
        postings: [
          ['dispute_fees', 'USD', 2_000],
          ['merchant_balance', 'USD', -2_000],
        ],
      });
      const { rows: pidRows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const bPid = pidRows[0]?.pid;

      // B tries to settle as won without returning any countered fee (correct from B's view).
      await begin(b);
      const bWork = (async () => {
        await b.query("UPDATE disputes SET status = 'won' WHERE id = $1", [id]);
        await insertRawEntry(b, {
          kind: 'dispute_won',
          disputeId: id,
          postings: [
            ['merchant_balance', 'USD', 10_000],
            ['disputed_funds_held', 'USD', -10_000],
          ],
        });
        await b.query('COMMIT');
      })();
      const bResult = bWork.then(
        () => null,
        (e: unknown) => e,
      );

      // Deterministically wait until B is blocked on A's row lock.
      for (let i = 0; i < 200; i++) {
        const { rows } = await db.pool.query<{ waiting: boolean }>(
          "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
          [bPid],
        );
        if (rows[0]?.waiting) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const { rows: w } = await db.pool.query<{ waiting: boolean }>(
        "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
        [bPid],
      );
      expect(w[0]?.waiting, 'B should be blocked on the dispute row lock').toBe(true);

      await a.query('COMMIT');
      const err = await bResult;
      expect(pgCode(err), String(err)).toBe(SQLSTATE.ledgerInconsistent);
      await b.query('ROLLBACK').catch(() => undefined);

      // The committed state is consistent (the function raises if not).
      await db.pool.query('SELECT assert_dispute_ledger_consistent($1)', [id]);
      const { rows: st } = await db.pool.query<{ status: string }>(
        'SELECT status FROM disputes WHERE id = $1',
        [id],
      );
      expect(st[0]?.status).toBe('submitted');
    } finally {
      await a.end();
      await b.end();
    }
  });
});

describe('review finding 4: lifecycle entries have a fixed shape', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
    await begin(c);
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  it('dispute_opened may not touch dispute_losses', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      counteredFeeCents: 0,
    });
    await begin(c);
    await insertRawEntry(c, {
      kind: 'evidence_submitted',
      disputeId: id,
      postings: [
        ['dispute_losses', 'USD', 99_999],
        ['merchant_balance', 'USD', -99_999],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('evidence_submitted may not move held funds', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      counteredFeeCents: 0,
    });
    await begin(c);
    await insertRawEntry(c, {
      kind: 'evidence_submitted',
      disputeId: id,
      postings: [
        ['dispute_fees', 'USD', 1_000],
        ['disputed_funds_held', 'USD', 5],
        ['merchant_balance', 'USD', -1_005],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('a write-off must go to dispute_losses, not back to the merchant', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    await begin(c);
    await c.query("UPDATE disputes SET status = 'expired' WHERE id = $1", [id]);
    await insertRawEntry(c, {
      kind: 'funds_written_off',
      disputeId: id,
      postings: [
        ['merchant_balance', 'USD', 10_000],
        ['disputed_funds_held', 'USD', -10_000],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('dispute_opened must hold exactly the disputed amount even if other lines balance it', async () => {
    const { rows } = await c.query<{ id: number }>(
      `INSERT INTO disputes (stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason)
       VALUES ('dp_shape1', 'ch_shape1', 1000, 'USD', 'fraudulent') RETURNING id`,
    );
    await insertRawEntry(c, {
      kind: 'dispute_opened',
      disputeId: rows[0]?.id ?? null,
      postings: [
        ['disputed_funds_held', 'USD', 1_000],
        ['merchant_balance', 'USD', -1_000],
        ['dispute_losses', 'USD', 99_999],
        ['merchant_balance', 'USD', -99_999],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });
});

describe('review finding 5: stored amounts stay within the JS safe-integer range', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
    await begin(c);
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  it('rejects a dispute amount above 2^53 - 1', async () => {
    await expectPgError(
      c.query(
        `INSERT INTO disputes (stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason)
         VALUES ('dp_big', 'ch_big', 9007199254740992, 'USD', 'fraudulent')`,
      ),
      SQLSTATE.checkViolation,
    );
  });

  it.each(['9007199254740992', '-9007199254740992'])(
    'rejects a posting of %s cents',
    async (amt) => {
      const { rows } = await c.query<{ id: number }>(
        "INSERT INTO journal_entries (kind, description) VALUES ('adjustment', 'x') RETURNING id",
      );
      // Sent as text and cast in SQL, so the exact value reaches the database.
      await expectPgError(
        c.query(
          `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
         SELECT $1, id, 'USD', $2::bigint FROM ledger_accounts WHERE code = 'merchant_balance'`,
          [rows[0]?.id, amt],
        ),
        SQLSTATE.checkViolation,
      );
    },
  );
});

describe('review finding 6: deadline/reason changes and notes are attributed', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  it('moving the evidence deadline writes a details_changed event with old and new values', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    await begin(c);
    await c.query(
      "UPDATE disputes SET evidence_due_by = '2030-01-01T00:00:00Z', reason = 'duplicate' WHERE id = $1",
      [id],
    );
    await c.query('COMMIT');
    const { rows } = await db.pool.query<{
      type: string;
      actor_id: string;
      data: Record<string, { to: unknown }>;
    }>(
      "SELECT type, actor_id, data FROM dispute_events WHERE dispute_id = $1 AND type = 'details_changed'",
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe(TEST_ACTOR.id);
    expect(rows[0]?.data.reason?.to).toBe('duplicate');
    expect(String(rows[0]?.data.evidence_due_by?.to)).toMatch(/^2030-01-01/);
  });

  it('refuses an unattributed deadline change', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    await c.query('BEGIN');
    await expectPgError(
      c.query("UPDATE disputes SET evidence_due_by = now() - interval '1 day' WHERE id = $1", [id]),
      SQLSTATE.noActor,
    );
  });

  it('a note records the real actor, not whatever the caller claims', async () => {
    const id = await createDisputeAt(db.pool, []);
    await c.query('BEGIN');
    await setActor(c, { type: 'agent', id: 'admin' });
    const { rows } = await c.query<{ actor_type: string; actor_id: string }>(
      `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, data)
       VALUES ($1, 'note_added', 'stripe_webhook', 'evt_fake', '{"body":"x"}')
       RETURNING actor_type, actor_id`,
      [id],
    );
    await c.query('COMMIT');
    expect(rows[0]).toEqual({ actor_type: 'agent', actor_id: 'admin' });
  });

  it('refuses a note with no actor set', async () => {
    const id = await createDisputeAt(db.pool, []);
    await c.query('BEGIN');
    await expectPgError(
      c.query(
        `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, data)
         VALUES ($1, 'note_added', 'agent', 'someone', '{"body":"x"}')`,
        [id],
      ),
      SQLSTATE.noActor,
    );
  });

  it('refuses forged details_changed events', async () => {
    const id = await createDisputeAt(db.pool, []);
    await begin(c);
    await expectPgError(
      c.query(
        `INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id) VALUES ($1, 'details_changed', 'agent', 'x')`,
        [id],
      ),
      SQLSTATE.immutable,
    );
  });
});
