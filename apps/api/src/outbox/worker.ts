import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';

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
 * Failures: the handler runs inside a SAVEPOINT and ends with `SET CONSTRAINTS ALL IMMEDIATE`,
 * so deferred ledger checks fire inside the savepoint where they can be caught. On failure we
 * roll back to the savepoint (discarding the handler's writes but keeping the row lock) and
 * record the attempt, the error and the next retry time, or dead-letter the row.
 */
export async function processOne(opts: WorkerOptions): Promise<boolean> {
  const log = opts.log ?? silent;
  const maxAttempts = opts.maxAttempts ?? 8;
  const backoff = opts.backoffMs ?? defaultBackoffMs;
  const client = await opts.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, aggregate, aggregate_id AS "aggregateId", payload, attempts
         FROM outbox
        WHERE processed_at IS NULL AND dead_at IS NULL AND available_at <= now()
        ORDER BY available_at, id
        LIMIT 1
          FOR UPDATE SKIP LOCKED`,
    );
    const row = rows[0];
    if (!row) {
      await client.query('COMMIT');
      return false;
    }

    await client.query('SAVEPOINT handler');
    try {
      await opts.handler(client, row);
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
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
      log.info({ outboxId: row.id, attempts: row.attempts + 1 }, 'outbox row processed');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT handler');
      const attempts = row.attempts + 1;
      const dead = (opts.isPermanent?.(err) ?? false) || attempts >= maxAttempts;
      await client.query(
        `UPDATE outbox
            SET attempts = $2, last_error = $3,
                dead_at = CASE WHEN $4 THEN now() END,
                available_at = CASE WHEN $4 THEN available_at ELSE now() + ($5 || ' milliseconds')::interval END
          WHERE id = $1`,
        [row.id, attempts, describe(err).slice(0, 2_000), dead, String(backoff(attempts))],
      );
      await client.query('COMMIT');
      const fields = { outboxId: row.id, attempts, err: describe(err) };
      if (dead) log.error(fields, 'outbox row dead-lettered');
      else log.warn(fields, 'outbox row failed; will retry');
    }
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Process ready rows until none are left (or `max` were processed). */
export async function drain(opts: WorkerOptions, max = Infinity): Promise<number> {
  let n = 0;
  while (n < max && (await processOne(opts))) n += 1;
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
