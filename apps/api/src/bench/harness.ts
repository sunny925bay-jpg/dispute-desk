import { execSync } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { migrate } from '../db/migrate.js';
import { createPool } from '../db/pg.js';

/**
 * Benchmark harness: a fresh throwaway database (ddbench_<timestamp>) on the DATABASE_URL server,
 * fully migrated, and the real Fastify app listening on a real TCP port. Nothing is mocked.
 * Logging is off (as it would be measured in production at "warn"), and the worker is NOT
 * running during load, so the numbers are for webhook intake alone.
 */
export interface BenchContext {
  url: string;
  pool: pg.Pool;
  secret: string;
}

export function machineInfo(): Record<string, string> {
  const sh = (cmd: string) => {
    try {
      return execSync(cmd, { encoding: 'utf8' }).trim();
    } catch {
      return 'unknown';
    }
  };
  return {
    date: new Date().toISOString(),
    cpu: `${String(cpus().length)} x ${cpus()[0]?.model ?? 'unknown'}`,
    memory: `${String(Math.round(totalmem() / 1024 ** 3))} GiB`,
    kernel: sh('uname -sr'),
    node: process.version,
  };
}

export async function withBenchServer<T>(fn: (ctx: BenchContext) => Promise<T>): Promise<T> {
  const env = loadEnv();
  const name = `ddbench_${String(Date.now())}`;
  const adminUrl = env.DATABASE_URL;
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = `/${name}`;

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  let app: FastifyInstance | undefined;
  const pool = createPool(dbUrl.toString(), 20, () => undefined);
  try {
    await migrate({ databaseUrl: dbUrl.toString() });
    const { rows } = await pool.query<{ v: string }>(
      "SELECT current_setting('server_version') AS v",
    );
    console.log(JSON.stringify({ machine: { ...machineInfo(), postgres: rows[0]?.v ?? '?' } }));
    app = await buildApp({ pool, webhookSecret: env.STRIPE_WEBHOOK_SECRET, logger: false });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    return await fn({ url, pool, secret: env.STRIPE_WEBHOOK_SECRET });
  } finally {
    await app?.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

export async function countRows(pool: pg.Pool, table: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::bigint AS n FROM ${table}`);
  return rows[0]?.n ?? -1;
}

/**
 * Count rows once the table has stopped changing. autocannon resolves when its time is up, but
 * requests already in flight may still commit afterwards; counting immediately would attribute
 * them to the wrong window.
 */
export async function settledCount(pool: pg.Pool, table: string): Promise<number> {
  let last = -1;
  for (let i = 0; i < 50; i++) {
    const n = await countRows(pool, table);
    if (n === last) return n;
    last = n;
    await new Promise((r) => setTimeout(r, 200));
  }
  return last;
}
