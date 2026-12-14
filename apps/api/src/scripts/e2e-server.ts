/**
 * Start the real API for Playwright against a fresh, throwaway e2e database:
 *   1. drop and recreate the database named in E2E_DATABASE_URL (refuses unless the name
 *      contains "e2e", so it can never wipe a real database),
 *   2. apply migrations, create the admin user,
 *   3. start the normal server (src/main.ts) with worker and sweeper.
 * The test setup project then seeds data through the webhook endpoint (src/scripts/seed.ts).
 */
import pg from 'pg';
import { upsertAdmin } from '../auth/sessions.js';
import { migrate } from '../db/migrate.js';
import { createPool } from '../db/pg.js';

const url =
  process.env.E2E_DATABASE_URL ?? 'postgres://dispute:dispute@localhost:5432/dispute_desk_e2e';
const parsed = new URL(url);
const dbName = parsed.pathname.slice(1);
if (!/^[a-z0-9_]*e2e[a-z0-9_]*$/.test(dbName)) {
  console.error(`refusing to reset database "${dbName}": its name must contain "e2e"`);
  process.exit(1);
}
const adminUrl = new URL(url);
adminUrl.pathname = '/postgres';

const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
await admin.query(`CREATE DATABASE "${dbName}"`);
await admin.end();
await migrate({ databaseUrl: url });

const pool = createPool(url, 1);
await upsertAdmin(
  pool,
  process.env.ADMIN_USERNAME ?? 'admin',
  process.env.ADMIN_PASSWORD ?? 'e2e-admin-password',
);
await pool.end();

process.env.DATABASE_URL = url;
process.env.RUN_MIGRATIONS = 'false';
process.env.WORKER_POLL_MS ??= '200';
await import('../main.js');
