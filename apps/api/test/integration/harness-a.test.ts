import { describe, expect, it } from 'vitest';
import { useTestDatabase } from '../support/db.js';

// Two identical files (harness-a, harness-b) run in parallel. Each creates the SAME table
// name without IF NOT EXISTS; if they shared a database one of them would fail.
const db = useTestDatabase();

describe('per-file test database (a)', () => {
  it('connects to its own freshly cloned database', async () => {
    const { rows } = await db.pool.query<{ current_database: string }>('SELECT current_database()');
    expect(rows[0]?.current_database).toBe(db.name);
  });

  it('is cloned from the migrated template (migrations table present)', async () => {
    const { rows } = await db.pool.query<{ t: string | null }>(
      "SELECT to_regclass('public.pgmigrations')::text AS t",
    );
    expect(rows[0]?.t).toBe('pgmigrations');
  });

  it('is isolated from other test files', async () => {
    await db.pool.query('CREATE TABLE harness_probe (file text PRIMARY KEY)');
    await db.pool.query('INSERT INTO harness_probe VALUES ($1)', ['a']);
    const { rows } = await db.pool.query<{ file: string }>('SELECT file FROM harness_probe');
    expect(rows).toEqual([{ file: 'a' }]);
  });

  it('hands out real, separate server connections', async () => {
    const c1 = await db.connect();
    const c2 = await db.connect();
    const [p1, p2] = await Promise.all([
      c1.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      c2.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    ]);
    expect(p1.rows[0]?.pid).not.toBe(p2.rows[0]?.pid);
  });
});
