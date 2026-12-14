import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

/** Absolute path of the SQL migrations directory (apps/api/migrations). */
export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

export const MIGRATIONS_TABLE = 'pgmigrations';

export interface MigrateOptions {
  databaseUrl: string;
  direction?: 'up' | 'down';
  /** Number of migrations to run; defaults to all (up) or one (down). */
  count?: number;
  log?: (msg: string) => void;
}

/**
 * Applies SQL migrations from MIGRATIONS_DIR. Each migration runs in its own transaction,
 * and node-pg-migrate takes an advisory lock so two concurrent runners cannot interleave.
 */
export async function migrate(opts: MigrateOptions): Promise<void> {
  const direction = opts.direction ?? 'up';
  await runner({
    databaseUrl: opts.databaseUrl,
    dir: MIGRATIONS_DIR,
    migrationsTable: MIGRATIONS_TABLE,
    direction,
    count: opts.count ?? (direction === 'up' ? Infinity : 1),
    checkOrder: true,
    noLock: false,
    log: opts.log ?? (() => undefined),
    verbose: false,
  });
}
