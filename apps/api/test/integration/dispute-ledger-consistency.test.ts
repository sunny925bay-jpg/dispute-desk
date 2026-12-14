import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/db/pg.js';
import { transitionDispute } from '../../src/disputes/lifecycle.js';
import { useTestDatabase } from '../support/db.js';
import {
  TEST_ACTOR,
  begin,
  createDisputeAt,
  disputeBalances,
  insertRawEntry,
  newDisputeInput,
} from '../support/fixtures.js';
import { SQLSTATE, expectPgError } from '../support/pg-errors.js';

const db = useTestDatabase();

/**
 * The deferred dispute/ledger consistency check: a dispute's state and its ledger entries must
 * agree at COMMIT. These tests bypass the lifecycle service and write raw SQL, to prove the
 * database (not the application) is what holds the line.
 */
describe('dispute <-> ledger consistency (deferred)', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
    await begin(c);
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  async function rawDispute(amount = 10_000): Promise<number> {
    const i = newDisputeInput({ amountCents: amount });
    const { rows } = await c.query<{ id: number }>(
      `INSERT INTO disputes (stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason)
       VALUES ($1, $2, $3, 'USD', 'fraudulent') RETURNING id`,
      [i.stripeDisputeId, i.stripeChargeId, amount],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('no id');
    return id;
  }

  const held = (n: number): [string, string, number][] => [
    ['disputed_funds_held', 'USD', n],
    ['merchant_balance', 'USD', -n],
  ];

  it('rejects a dispute created without its dispute_opened entry', async () => {
    await rawDispute();
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects a dispute_opened entry that holds the wrong amount', async () => {
    const id = await rawDispute(10_000);
    await insertRawEntry(c, { kind: 'dispute_opened', disputeId: id, postings: held(9_999) });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects postings in a currency other than the dispute currency', async () => {
    const id = await rawDispute(10_000);
    await insertRawEntry(c, {
      kind: 'dispute_opened',
      disputeId: id,
      postings: [...held(10_000), ['dispute_fees', 'EUR', 100], ['merchant_balance', 'EUR', -100]],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects a received fee posted as a credit', async () => {
    const id = await rawDispute(10_000);
    await insertRawEntry(c, {
      kind: 'dispute_opened',
      disputeId: id,
      postings: [...held(10_000), ['dispute_fees', 'USD', -100], ['merchant_balance', 'USD', 100]],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects moving to won without the dispute_won entry', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted']);
    await begin(c);
    await c.query("UPDATE disputes SET status = 'won' WHERE id = $1", [id]);
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects a win that returns more than the countered fee (received fee must stay expensed)', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      receivedFeeCents: 1_500,
      counteredFeeCents: 1_500,
    });
    await begin(c);
    await c.query("UPDATE disputes SET status = 'won' WHERE id = $1", [id]);
    await insertRawEntry(c, {
      kind: 'dispute_won',
      disputeId: id,
      postings: [
        ['merchant_balance', 'USD', 10_000],
        ['disputed_funds_held', 'USD', -10_000],
        ['merchant_balance', 'USD', 3_000], // tries to return both fees
        ['dispute_fees', 'USD', -3_000],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects a win that does not return the countered fee', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      counteredFeeCents: 1_500,
    });
    await begin(c);
    await c.query("UPDATE disputes SET status = 'won' WHERE id = $1", [id]);
    await insertRawEntry(c, {
      kind: 'dispute_won',
      disputeId: id,
      postings: [
        ['merchant_balance', 'USD', 10_000],
        ['disputed_funds_held', 'USD', -10_000],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects settling with only part of the held funds written off', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted']);
    await begin(c);
    await c.query("UPDATE disputes SET status = 'lost' WHERE id = $1", [id]);
    await insertRawEntry(c, {
      kind: 'funds_written_off',
      disputeId: id,
      postings: [
        ['dispute_losses', 'USD', 5_000],
        ['disputed_funds_held', 'USD', -5_000], // 5,000 of 10,000 would still be "held"
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects an evidence_submitted entry (countered fee) on an expired dispute', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due', 'expired']);
    await begin(c);
    await insertRawEntry(c, {
      kind: 'evidence_submitted',
      disputeId: id,
      postings: [
        ['dispute_fees', 'USD', 1_500],
        ['merchant_balance', 'USD', -1_500],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });

  it('rejects a write-off entry that also touches the fee account', async () => {
    await c.query('ROLLBACK');
    const id = await createDisputeAt(db.pool, ['evidence_due']);
    await begin(c);
    await c.query("UPDATE disputes SET status = 'expired' WHERE id = $1", [id]);
    await insertRawEntry(c, {
      kind: 'funds_written_off',
      disputeId: id,
      postings: [
        ['dispute_losses', 'USD', 10_000],
        ['disputed_funds_held', 'USD', -10_000],
        ['merchant_balance', 'USD', 1_500], // sneaks the received fee back
        ['dispute_fees', 'USD', -1_500],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.ledgerInconsistent);
  });
});

describe('each lifecycle entry at most once per dispute (unique index)', () => {
  it('rejects expensing the countered fee twice', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted'], {
      counteredFeeCents: 1_500,
    });
    await expectPgError(
      withTransaction(db.pool, async (c) => {
        await insertRawEntry(c, {
          kind: 'evidence_submitted',
          disputeId: id,
          postings: [
            ['dispute_fees', 'USD', 1_500],
            ['merchant_balance', 'USD', -1_500],
          ],
        });
      }),
      SQLSTATE.uniqueViolation,
    );
  });

  it('rejects a second dispute_opened entry (received fee expensed twice)', async () => {
    const id = await createDisputeAt(db.pool, []);
    await expectPgError(
      withTransaction(db.pool, async (c) => {
        await insertRawEntry(c, {
          kind: 'dispute_opened',
          disputeId: id,
          postings: [
            ['dispute_fees', 'USD', 1_500],
            ['merchant_balance', 'USD', -1_500],
          ],
        });
      }),
      SQLSTATE.uniqueViolation,
    );
  });
});

describe('ADR-003: sweeper expiry racing a late Stripe "lost"', () => {
  it('cannot write off a dispute twice, by transition or by direct insert', async () => {
    // The sweeper got there first.
    const id = await createDisputeAt(db.pool, ['evidence_due', 'expired']);
    const settled = await disputeBalances(db.pool, id);

    // A late "lost" cannot move an expired case (expired -> lost is not a legal transition)...
    await expectPgError(
      withTransaction(db.pool, (c) => transitionDispute(c, id, { to: 'lost' }, TEST_ACTOR)),
      SQLSTATE.illegalTransition,
    );
    // ...a replayed "expired" is a no-op...
    const replay = await withTransaction(db.pool, (c) =>
      transitionDispute(c, id, { to: 'expired' }, TEST_ACTOR),
    );
    expect(replay.changed).toBe(false);
    // ...and even raw SQL cannot post a second write-off for the same dispute.
    await expectPgError(
      withTransaction(db.pool, async (c) => {
        await insertRawEntry(c, {
          kind: 'funds_written_off',
          disputeId: id,
          postings: [
            ['dispute_losses', 'USD', 10_000],
            ['disputed_funds_held', 'USD', -10_000],
          ],
        });
      }),
      SQLSTATE.uniqueViolation,
    );
    expect(await disputeBalances(db.pool, id)).toEqual(settled);
    expect(settled).toMatchObject({ disputed_funds_held: 0, dispute_losses: 10_000 });
  });

  it('two concurrent writers settling one dispute: exactly one succeeds', async () => {
    const id = await createDisputeAt(db.pool, ['evidence_due', 'submitted']);
    const outcomes = await Promise.allSettled([
      withTransaction(db.pool, (c) => transitionDispute(c, id, { to: 'won' }, TEST_ACTOR)),
      withTransaction(db.pool, (c) => transitionDispute(c, id, { to: 'lost' }, TEST_ACTOR)),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM journal_entries
        WHERE dispute_id = $1 AND kind IN ('dispute_won', 'funds_written_off')`,
      [id],
    );
    expect(rows[0]?.n).toBe(1);
    expect((await disputeBalances(db.pool, id)).disputed_funds_held).toBe(0);
  });
});
