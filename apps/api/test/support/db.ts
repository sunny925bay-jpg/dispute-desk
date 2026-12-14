import pg from 'pg';
import { afterAll, beforeAll, inject } from 'vitest';
import { connectClient, createPool } from '../../src/db/pg.js';
import { makeTestDbName, quoteIdent, withDatabase } from './naming.js';

/**
 * Serializes CREATE DATABASE ... TEMPLATE across parallel test files. Postgres refuses to clone
 * a template that has other sessions attached ("source database is being accessed by other
 * users"); serializing clones is cheap (one clone takes milliseconds) and rules that out.
 * Arbitrary constant; only the test harness takes this lock.
 */
const CLONE_LOCK_KEY = 72_314_001;

export interface TestDatabase {
  /** Connection string of this file's private database. */
  readonly url: string;
  readonly name: string;
  /** Shared pool for ordinary queries. */
  readonly pool: pg.Pool;
  /** A brand-new dedicated connection (for concurrency tests). Caller must `end()` it. */
  connect(): Promise<pg.Client>;
}

/**
 * Gives the calling test file its own database, cloned from the migrated template.
 * Call at module top level; the database is created in beforeAll and dropped in afterAll.
 */
export function useTestDatabase(): TestDatabase {
  const adminUrl = inject('adminDatabaseUrl');
  const template = inject('templateDatabase');
  const name = makeTestDbName('f');
  const url = withDatabase(adminUrl, name);
  let pool: pg.Pool | undefined;
  const clients = new Set<pg.Client>();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query('SELECT pg_advisory_lock($1)', [CLONE_LOCK_KEY]);
      try {
        await admin.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}`);
      } finally {
        await admin.query('SELECT pg_advisory_unlock($1)', [CLONE_LOCK_KEY]);
      }
    } finally {
      await admin.end();
    }
    // Dropping the database WITH (FORCE) kills idle connections; that is expected here.
    pool = createPool(url, 10, () => undefined);
  });

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => undefined);
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  return {
    url,
    name,
    get pool() {
      if (!pool) throw new Error('useTestDatabase(): pool used before beforeAll ran');
      return pool;
    },
    async connect() {
      const c = await connectClient(url);
      clients.add(c);
      return c;
    },
  };
}
