import { describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { useTestDatabase } from '../support/db.js';

const db = useTestDatabase();

async function tables(): Promise<string[]> {
  const { rows } = await db.pool.query<{ t: string }>(
    `SELECT table_name AS t FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> 'pgmigrations' ORDER BY 1`,
  );
  return rows.map((r) => r.t);
}

describe('migrations', () => {
  it('roll all the way down and back up cleanly', async () => {
    const before = await tables();
    expect(before).toEqual([
      'admin_users',
      'dispute_events',
      'disputes',
      'journal_entries',
      'ledger_accounts',
      'outbox',
      'postings',
      'sessions',
      'trial_balance',
      'webhook_events',
    ]);
    await migrate({ databaseUrl: db.url, direction: 'down', count: Infinity });
    expect(await tables()).toEqual([]);
    await migrate({ databaseUrl: db.url, direction: 'up' });
    expect(await tables()).toEqual(before);
  });

  it('re-running up is a no-op', async () => {
    await migrate({ databaseUrl: db.url, direction: 'up' });
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM pgmigrations',
    );
    expect(rows[0]?.n).toBe(5);
  });
});
