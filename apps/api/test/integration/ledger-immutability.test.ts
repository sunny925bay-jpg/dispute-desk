import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../support/db.js';
import { createDisputeAt } from '../support/fixtures.js';
import { SQLSTATE, expectPgError } from '../support/pg-errors.js';

const db = useTestDatabase();

/** Every statement that would rewrite history, per table. Each must fail with DD003. */
const ATTACKS: Record<string, string[]> = {
  postings: [
    'UPDATE postings SET amount_cents = amount_cents + 1',
    'UPDATE postings SET currency = currency',
    'DELETE FROM postings',
    'TRUNCATE postings CASCADE',
  ],
  journal_entries: [
    "UPDATE journal_entries SET description = 'edited'",
    'DELETE FROM journal_entries',
    'TRUNCATE journal_entries CASCADE',
  ],
  ledger_accounts: [
    "UPDATE ledger_accounts SET name = 'renamed'",
    'DELETE FROM ledger_accounts',
    'TRUNCATE ledger_accounts CASCADE',
  ],
  dispute_events: [
    "UPDATE dispute_events SET actor_id = 'someone-else'",
    'DELETE FROM dispute_events',
    'TRUNCATE dispute_events',
  ],
  disputes: ['DELETE FROM disputes', 'TRUNCATE disputes CASCADE'],
};

describe('immutability triggers', () => {
  let c: pg.Client;
  let snapshot: string;

  async function fingerprint(): Promise<string> {
    const { rows } = await db.pool.query<{ fp: string }>(
      `SELECT md5(
         (SELECT coalesce(string_agg(p::text, ',' ORDER BY id), '') FROM postings p) ||
         (SELECT coalesce(string_agg(j::text, ',' ORDER BY id), '') FROM journal_entries j) ||
         (SELECT coalesce(string_agg(e::text, ',' ORDER BY id), '') FROM dispute_events e)
       ) AS fp`,
    );
    return rows[0]?.fp ?? '';
  }

  beforeAll(async () => {
    // Real history to attack: one dispute that was opened, submitted and won.
    await createDisputeAt(db.pool, ['evidence_due', 'submitted', 'won']);
    snapshot = await fingerprint();
    c = await db.connect();
  });
  afterAll(async () => {
    await c.end();
  });

  for (const [table, statements] of Object.entries(ATTACKS)) {
    for (const sql of statements) {
      it(`${table}: rejects \`${sql}\``, async () => {
        await expectPgError(c.query(sql), SQLSTATE.immutable);
      });
    }
  }

  it('history is byte-for-byte unchanged after every attack', async () => {
    expect(await fingerprint()).toBe(snapshot);
  });
});
