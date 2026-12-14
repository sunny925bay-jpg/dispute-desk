import { randomBytes } from 'node:crypto';

/** All databases created by the test harness start with this prefix. */
export const TEST_DB_PREFIX = 'ddtest_';

const SAFE_IDENT = /^[a-z][a-z0-9_]{0,62}$/;

/** Quote a database name we generated ourselves, after checking it is a plain identifier. */
export function quoteIdent(name: string): string {
  if (!SAFE_IDENT.test(name)) throw new Error(`Refusing unsafe identifier: ${name}`);
  return `"${name}"`;
}

/**
 * `ddtest_<kind>_<epochMs>_<random>`. The timestamp lets a later run garbage-collect databases
 * left behind by a crashed run without touching databases of a run still in progress.
 */
export function makeTestDbName(kind: 'tpl' | 'f'): string {
  return `${TEST_DB_PREFIX}${kind}_${Date.now()}_${randomBytes(4).toString('hex')}`;
}

export function epochFromTestDbName(name: string): number | null {
  const m = /^ddtest_(?:tpl|f)_(\d+)_[0-9a-f]+$/.exec(name);
  return m?.[1] ? Number(m[1]) : null;
}

/** Same server and credentials as `baseUrl`, different database. */
export function withDatabase(baseUrl: string, database: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${database}`;
  return u.toString();
}
