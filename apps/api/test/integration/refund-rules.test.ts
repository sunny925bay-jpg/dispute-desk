import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../support/db.js';
import { disputeViaWebhook } from '../support/deliver.js';
import { begin, insertRawEntry } from '../support/fixtures.js';
import { SQLSTATE, pgCode } from '../support/pg-errors.js';

const db = useTestDatabase();
const DD006 = 'DD006';

/** The refund rules hold in the database itself, for raw SQL as well as the API. */
describe('partial refund rules (database-enforced)', () => {
  let c: pg.Client;
  beforeEach(async () => {
    c = await db.connect();
  });
  afterEach(async () => {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  });

  const refund = (disputeId: number, cents: number): Parameters<typeof insertRawEntry>[1] => ({
    kind: 'partial_refund',
    disputeId,
    postings: [
      ['customer_refunds', 'USD', cents],
      ['merchant_balance', 'USD', -cents],
    ],
  });

  async function fails(work: () => Promise<unknown>): Promise<string | undefined> {
    try {
      await work();
    } catch (e) {
      return pgCode(e);
    }
    return undefined;
  }

  it('refunds may add up to exactly the disputed amount, and not a cent more', async () => {
    const { id } = await disputeViaWebhook(db.pool, { amount: 1_000 });
    await begin(c);
    await insertRawEntry(c, refund(id, 600));
    await insertRawEntry(c, refund(id, 400));
    await c.query('COMMIT');
    await begin(c);
    await insertRawEntry(c, refund(id, 1));
    expect(await fails(() => c.query('COMMIT'))).toBe(DD006);
  });

  it.each(['lost', 'expired'])('refuses a refund on a %s dispute', async (outcome) => {
    const { id } = await disputeViaWebhook(db.pool, {
      then: [{ status: 'lost', submissionCount: outcome === 'lost' ? 1 : 0 }],
    });
    await begin(c);
    expect(await fails(() => insertRawEntry(c, refund(id, 1)))).toBe(DD006);
  });

  it('a refund may only debit customer_refunds and credit merchant_balance', async () => {
    const { id } = await disputeViaWebhook(db.pool, { amount: 1_000 });
    await begin(c);
    await insertRawEntry(c, {
      kind: 'partial_refund',
      disputeId: id,
      postings: [
        ['customer_refunds', 'USD', 100],
        ['disputed_funds_held', 'USD', -100], // would release held funds through the back door
      ],
    });
    expect(await fails(() => c.query('COMMIT'))).toBe(SQLSTATE.ledgerInconsistent);
  });

  it('concurrent refunds that each fit but together exceed the amount: exactly one commits', async () => {
    const { id } = await disputeViaWebhook(db.pool, { amount: 1_000 });
    const a = await db.connect();
    const b = await db.connect();
    try {
      await begin(a);
      await begin(b);
      await insertRawEntry(a, refund(id, 700));
      const bWork = (async () => {
        await insertRawEntry(b, refund(id, 700)); // blocks on the dispute row lock held by a
        await b.query('COMMIT');
      })().then(
        () => undefined,
        (e: unknown) => pgCode(e),
      );
      await new Promise((r) => setTimeout(r, 100));
      await a.query('COMMIT');
      expect(await bWork).toBe(DD006);
      await b.query('ROLLBACK').catch(() => undefined);
      const { rows } = await db.pool.query<{ total: number }>(
        `SELECT sum(p.amount_cents)::bigint AS total FROM postings p
           JOIN journal_entries j ON j.id = p.journal_entry_id JOIN ledger_accounts l ON l.id = p.account_id
          WHERE j.dispute_id = $1 AND l.code = 'customer_refunds'`,
        [id],
      );
      expect(rows[0]?.total).toBe(700);
    } finally {
      await a.end();
      await b.end();
    }
  });
});
