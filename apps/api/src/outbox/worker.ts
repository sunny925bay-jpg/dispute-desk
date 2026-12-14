import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Queryable } from '../db/pg.js';

export interface OutboxRow {
  id: number;
  aggregate: string;
  aggregateId: number;
  payload: unknown;
  attempts: number;
}

/** Handles one claimed row inside the claiming transaction. Throw to fail the attempt. */
export type OutboxHandler = (client: pg.PoolClient, row: OutboxRow) => Promise<void>;

export interface WorkerLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface WorkerOptions {
  pool: pg.Pool;
  handler: OutboxHandler;
  /** Errors for which `isPermanent` returns true are dead-lettered on the first failure. */
  isPermanent?: (err: unknown) => boolean;
  maxAttempts?: number;
  /** Delay before retry number `attempts + 1`. */
  backoffMs?: (attempts: number) => number;
  log?: WorkerLogger;
  /** Max wait for a row/advisory lock inside a job (ms). Default 5000. */
  lockTimeoutMs?: number;
  /** Max duration of any one statement inside a job (ms). Default 30000. */
  statementTimeoutMs?: number;
  /** When aborted, `drain` stops after the current row. */
  signal?: AbortSignal;
}

/** Exponential backoff: 1 s, 2 s, 4 s, ... capped at 5 minutes. */
export function defaultBackoffMs(attempts: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempts - 1), 300_000);
}

const silent: WorkerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/**
 * Claim and process ONE ready outbox row. Returns false when nothing was ready.
 *
 * Exactly-once: the claim (`FOR UPDATE SKIP LOCKED`), the handler's writes and the
 * `processed_at` mark share one transaction, so they commit together or not at all, and a
 * second worker skips the locked row instead of waiting for it.
 *
 * Failures:
 * - In the handler: it runs inside a SAVEPOINT and ends with `SET CONSTRAINTS ALL IMMEDIATE`,
 *   so deferred ledger checks fire inside the savepoint where they can be caught. We roll back
 *   to the savepoint (discarding the handler's writes but keeping the row lock) and record the
 *   attempt, error and next retry time in the same transaction, or dead-letter the row.
 * - After the handler (marking processed, or COMMIT itself): the whole transaction is rolled
 *   back and the attempt is recorded in a fresh transaction, so the row backs off instead of
 *   being re-claimed first on every poll and starving the queue.
 * - Waiting: `lock_timeout` and `statement_timeout` are set for the transaction, so a session
 *   that holds a dispute row (or a slow query) turns into a normal failed attempt instead of
 *   freezing the worker.
 */
export async function processOne(opts: WorkerOptions): Promise<boolean> {
  const log = opts.log ?? silent;
  const maxAttempts = opts.maxAttempts ?? 8;
  const backoff = opts.backoffMs ?? defaultBackoffMs;
  const client = await opts.pool.connect();
  let release: Error | undefined;
  let row: OutboxRow | undefined;

  const recordFailure = async (db: Queryable, err: unknown): Promise<void> => {
    if (!row) return;
    const attempts = row.attempts + 1;
    const dead = (opts.isPermanent?.(err) ?? false) || attempts >= maxAttempts;
    await db.query(
      `UPDATE outbox
          SET attempts = $2, last_error = $3,
              dead_at = CASE WHEN $4 THEN now() END,
              available_at = CASE WHEN $4 THEN available_at ELSE now() + ($5 || ' milliseconds')::interval END
        WHERE id = $1 AND processed_at IS NULL`,
      [row.id, attempts, describe(err).slice(0, 2_000), dead, String(backoff(attempts))],
    );
    const fields = { outboxId: row.id, attempts, err: describe(err) };
    if (dead) log.error(fields, 'outbox row dead-lettered');
    else log.warn(fields, 'outbox row failed; will retry');
  };

  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = ${String(opts.lockTimeoutMs ?? 5_000)}`);
    await client.query(
      `SET LOCAL statement_timeout = ${String(opts.statementTimeoutMs ?? 30_000)}`,
    );
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, aggregate, aggregate_id AS "aggregateId", payload, attempts
         FROM outbox
        WHERE processed_at IS NULL AND dead_at IS NULL AND available_at <= now()
        ORDER BY available_at, id
        LIMIT 1
          FOR UPDATE SKIP LOCKED`,
    );
    row = rows[0];
    if (!row) {
      await client.query('COMMIT');
      return false;
    }

    await client.query('SAVEPOINT handler');
    try {
      await opts.handler(client, row);
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT handler');
      await recordFailure(client, err);
      await client.query('COMMIT');
      return true;
    }

    try {
      await client.query('RELEASE SAVEPOINT handler');
      await client.query(
        'UPDATE outbox SET processed_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1',
        [row.id],
      );
      if (row.aggregate === 'stripe_event') {
        await client.query('UPDATE webhook_events SET processed_at = now() WHERE id = $1', [
          row.aggregateId,
        ]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      log.error(
        { outboxId: row.id, err: describe(err) },
        'outbox row failed after its handler; recording attempt',
      );
      // A fresh transaction: the original one is gone, and the row is free again.
      await client.query('BEGIN');
      await recordFailure(client, err);
      await client.query('COMMIT');
      return true;
    }
    log.info({ outboxId: row.id, attempts: row.attempts + 1 }, 'outbox row processed');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
      // The connection is in an unknown state: destroy it instead of returning it to the pool.
      release = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    });
    throw err;
  } finally {
    client.release(release);
  }
}

/** Process ready rows until none are left (or `max` were processed). */
export async function drain(opts: WorkerOptions, max = Infinity): Promise<number> {
  let n = 0;
  while (n < max && !opts.signal?.aborted && (await processOne(opts))) n += 1;
  return n;
}

/**
 * Long-running loop: drain, then poll every `pollMs`. Stops when `signal` aborts, after the
 * current row finishes (graceful shutdown never abandons a half-processed transaction).
 */
export async function runWorker(
  opts: WorkerOptions & { signal: AbortSignal; pollMs?: number },
): Promise<void> {
  const log = opts.log ?? silent;
  while (!opts.signal.aborted) {
    try {
      await drain(opts, 100);
    } catch (err) {
      log.error({ err: describe(err) }, 'outbox worker error');
    }
    await sleep(opts.pollMs ?? 1_000, undefined, { signal: opts.signal }).catch(() => undefined);
  }
}
