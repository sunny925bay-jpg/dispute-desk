import { readFileSync } from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectClient, withTransaction, createPool } from '../../src/db/pg.js';
import { openDispute, transitionDispute } from '../../src/disputes/lifecycle.js';
import { useTestDatabase } from '../support/db.js';
import { TEST_ACTOR, newDisputeInput } from '../support/fixtures.js';
import { SQLSTATE, expectPgError, pgCode } from '../support/pg-errors.js';
import { randomBytes } from 'node:crypto';

const db = useTestDatabase();

/**
 * ADR-020: production runs the API as a role that neither owns the tables nor is a superuser.
 * This applies docs/sql/app-role.sql (with a per-run role name, since roles are cluster-wide)
 * and proves the role can do its job but cannot switch off the ledger's guarantees.
 */
describe('least-privilege app role (docs/sql/app-role.sql)', () => {
  const role = `dd_app_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  let appUrl: string;
  let appPool: pg.Pool;

  beforeAll(async () => {
    const sql = readFileSync(
      path.resolve(import.meta.dirname, '../../../../docs/sql/app-role.sql'),
      'utf8',
    )
      .replaceAll('dispute_desk_app', role)
      .replaceAll(":'app_password'", `'${password}'`);
    await db.pool.query(sql);
    const u = new URL(db.url);
    u.username = role;
    u.password = password;
    appUrl = u.toString();
    appPool = createPool(appUrl, 3, () => undefined);
  });

  afterAll(async () => {
    await appPool.end();
    // Owned objects/privileges must go before the role can be dropped.
    await db.pool.query(`DROP OWNED BY ${role}`);
    await db.pool.query(`DROP ROLE ${role}`);
  });

  it('can run the normal write path (open, transition, ledger entries)', async () => {
    const id = await withTransaction(appPool, (c) =>
      openDispute(c, newDisputeInput(), { receivedFeeCents: 1_500 }, TEST_ACTOR),
    );
    await withTransaction(appPool, (c) =>
      transitionDispute(c, id, { to: 'evidence_due' }, TEST_ACTOR),
    );
    const { rows } = await appPool.query<{ status: string }>(
      'SELECT status FROM disputes WHERE id = $1',
      [id],
    );
    expect(rows[0]?.status).toBe('evidence_due');
  });

  it('cannot disable the ledger triggers (not the owner)', async () => {
    const c = await connectClient(appUrl);
    try {
      for (const sql of [
        'ALTER TABLE postings DISABLE TRIGGER journal_entry_balanced',
        'ALTER TABLE postings DISABLE TRIGGER ALL',
        'ALTER TABLE journal_entries DISABLE TRIGGER journal_entries_immutable',
        'DROP TRIGGER postings_immutable ON postings',
      ]) {
        const err: unknown = await c.query(sql).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(pgCode(err), sql).toBe('42501'); // insufficient_privilege ("must be owner")
      }
    } finally {
      await c.end();
    }
  });

  it('cannot turn triggers off for the session (not a superuser)', async () => {
    const c = await connectClient(appUrl);
    try {
      await expectPgError(c.query("SET session_replication_role = 'replica'"), '42501');
    } finally {
      await c.end();
    }
  });

  it('cannot write to the migration bookkeeping table (read-only for /readyz)', async () => {
    const { rows } = await appPool.query<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM pgmigrations',
    );
    expect(rows[0]?.n).toBe(5);
    await expectPgError(
      appPool.query("INSERT INTO pgmigrations (name, run_on) VALUES ('x', now())"),
      '42501',
    );
    await expectPgError(appPool.query('DELETE FROM pgmigrations'), '42501');
  });

  it('still cannot rewrite history: immutability holds for the app role too', async () => {
    await expectPgError(
      appPool.query('UPDATE postings SET amount_cents = amount_cents + 1'),
      SQLSTATE.immutable,
    );
    await expectPgError(appPool.query('DELETE FROM journal_entries'), SQLSTATE.immutable);
  });
});
