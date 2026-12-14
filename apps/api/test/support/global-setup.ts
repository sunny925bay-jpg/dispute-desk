import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/db/migrate.js';
import {
  TEST_DB_PREFIX,
  epochFromTestDbName,
  makeTestDbName,
  quoteIdent,
  withDatabase,
} from './naming.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Connection string of the server's admin database (DATABASE_URL). */
    adminDatabaseUrl: string;
    /** Name of the migrated template database each test file is cloned from. */
    templateDatabase: string;
  }
}

const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * Runs once per `vitest run` for the integration project:
 *   1. garbage-collects test databases left by crashed runs (older than 1h),
 *   2. creates a fresh template database and applies all migrations to it,
 *   3. hands its name to test files, which clone it (see test/support/db.ts),
 *   4. drops the template on teardown.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) {
    throw new Error(
      'Integration tests need DATABASE_URL (e.g. `docker compose up -d postgres` and copy .env.example to .env).',
    );
  }

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE datname LIKE $1`,
      [`${TEST_DB_PREFIX}%`],
    );
    for (const { datname } of rows) {
      const epoch = epochFromTestDbName(datname);
      if (epoch !== null && Date.now() - epoch > STALE_AFTER_MS) {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(datname)} WITH (FORCE)`);
      }
    }

    const template = makeTestDbName('tpl');
    await admin.query(`CREATE DATABASE ${quoteIdent(template)}`);
    await migrate({ databaseUrl: withDatabase(adminUrl, template) });
    // Nobody may connect to the template from here on: cloning requires it to be idle.
    await admin.query(`ALTER DATABASE ${quoteIdent(template)} WITH ALLOW_CONNECTIONS false`);

    project.provide('adminDatabaseUrl', adminUrl);
    project.provide('templateDatabase', template);

    return async () => {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(template)} WITH (FORCE)`);
      } finally {
        await c.end();
      }
    };
  } finally {
    await admin.end();
  }
}
