import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../support/db.js';
import { begin, insertRawEntry } from '../support/fixtures.js';
import { SQLSTATE, expectPgError } from '../support/pg-errors.js';

const db = useTestDatabase();

/**
 * The balance rule is a DEFERRABLE INITIALLY DEFERRED constraint trigger: statements inside the
 * transaction succeed, and COMMIT is what fails. These tests use manual adjustment entries (no
 * dispute) so only the balance rule is under test.
 */
describe('journal entry balance (deferred constraint trigger)', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
    await begin(c);
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  async function countEntries(): Promise<number> {
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM journal_entries',
    );
    return rows[0]?.n ?? -1;
  }

  it('is declared DEFERRABLE INITIALLY DEFERRED in the catalog', async () => {
    const { rows } = await db.pool.query<{
      tgname: string;
      tgdeferrable: boolean;
      tginitdeferred: boolean;
    }>(
      `SELECT tgname, tgdeferrable, tginitdeferred FROM pg_trigger
        WHERE tgname IN ('journal_entry_balanced', 'journal_entry_has_postings',
                         'dispute_ledger_consistent', 'journal_entry_dispute_consistent')
        ORDER BY tgname`,
    );
    expect(rows).toHaveLength(4);
    for (const r of rows)
      expect(r, r.tgname).toMatchObject({ tgdeferrable: true, tginitdeferred: true });
  });

  it('accepts a balanced entry at commit', async () => {
    const before = await countEntries();
    await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 500],
        ['dispute_fees', 'USD', -500],
      ],
    });
    await c.query('COMMIT');
    expect(await countEntries()).toBe(before + 1);
  });

  it('lets an unbalanced entry be written mid-transaction but rejects it at COMMIT', async () => {
    const before = await countEntries();
    // Neither insert fails: the check is deferred until the entry is complete.
    await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 500],
        ['dispute_fees', 'USD', -499],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
    expect(await countEntries()).toBe(before); // nothing was persisted
  });

  it('rejects an entry that balances in total but not per currency', async () => {
    await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 500],
        ['dispute_fees', 'EUR', -500],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('rejects a multi-currency entry if any one currency is off', async () => {
    await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 500],
        ['dispute_fees', 'USD', -500],
        ['merchant_balance', 'EUR', 300],
        ['dispute_fees', 'EUR', -301],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('rejects an entry with no postings', async () => {
    await insertRawEntry(c, { kind: 'adjustment', postings: [] });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('rejects an entry with a single posting', async () => {
    await insertRawEntry(c, { kind: 'adjustment', postings: [['merchant_balance', 'USD', 1]] });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('rejects a zero-amount posting immediately (CHECK constraint)', async () => {
    await expectPgError(
      insertRawEntry(c, { kind: 'adjustment', postings: [['merchant_balance', 'USD', 0]] }),
      SQLSTATE.checkViolation,
    );
  });

  it('rejects a malformed currency code immediately', async () => {
    await expectPgError(
      insertRawEntry(c, { kind: 'adjustment', postings: [['merchant_balance', 'usd', 1]] }),
      SQLSTATE.checkViolation,
    );
  });

  it('cannot be skipped: SET CONSTRAINTS IMMEDIATE only makes the check run sooner', async () => {
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await expectPgError(
      insertRawEntry(c, {
        kind: 'adjustment',
        postings: [
          ['merchant_balance', 'USD', 500],
          ['dispute_fees', 'USD', -500],
        ],
      }),
      SQLSTATE.unbalanced, // fails on the first posting: the entry is incomplete right then
    );
  });

  it('rejects adding postings to an entry committed by an earlier transaction', async () => {
    const id = await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 700],
        ['dispute_fees', 'USD', -700],
      ],
    });
    await c.query('COMMIT');
    await begin(c);
    // Even a self-balancing pair cannot be appended to a committed entry.
    await expectPgError(
      c.query(
        `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
         SELECT $1, id, 'USD', 1 FROM ledger_accounts WHERE code = 'merchant_balance'`,
        [id],
      ),
      SQLSTATE.unbalanced,
    );
  });

  it('accepts a reversal that exactly negates the original, and only one', async () => {
    const original = await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 900],
        ['dispute_fees', 'USD', -900],
      ],
    });
    await insertRawEntry(c, {
      kind: 'reversal',
      reversalOf: original,
      postings: [
        ['merchant_balance', 'USD', -900],
        ['dispute_fees', 'USD', 900],
      ],
    });
    await c.query('COMMIT');

    await begin(c);
    await expectPgError(
      insertRawEntry(c, {
        kind: 'reversal',
        reversalOf: original,
        postings: [
          ['merchant_balance', 'USD', -900],
          ['dispute_fees', 'USD', 900],
        ],
      }),
      SQLSTATE.uniqueViolation,
    );
  });

  it('rejects a balanced reversal that is not the exact negation of the original', async () => {
    const original = await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 900],
        ['dispute_fees', 'USD', -900],
      ],
    });
    await insertRawEntry(c, {
      kind: 'reversal',
      reversalOf: original,
      postings: [
        ['merchant_balance', 'USD', -800],
        ['dispute_fees', 'USD', 800],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('rejects reversing a reversal', async () => {
    const original = await insertRawEntry(c, {
      kind: 'adjustment',
      postings: [
        ['merchant_balance', 'USD', 50],
        ['dispute_fees', 'USD', -50],
      ],
    });
    const reversal = await insertRawEntry(c, {
      kind: 'reversal',
      reversalOf: original,
      postings: [
        ['merchant_balance', 'USD', -50],
        ['dispute_fees', 'USD', 50],
      ],
    });
    await insertRawEntry(c, {
      kind: 'reversal',
      reversalOf: reversal,
      postings: [
        ['merchant_balance', 'USD', 50],
        ['dispute_fees', 'USD', -50],
      ],
    });
    await expectPgError(c.query('COMMIT'), SQLSTATE.unbalanced);
  });

  it('keeps the trial balance at zero per currency', async () => {
    await c.query('ROLLBACK');
    const { rows } = await db.pool.query<{ currency: string; net: number }>(
      'SELECT currency, sum(net_cents)::bigint AS net FROM trial_balance GROUP BY currency',
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.net).toBe(0);
  });
});
