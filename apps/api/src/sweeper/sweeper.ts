import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { transitionDispute } from '../disputes/lifecycle.js';
import type { WorkerLogger } from '../outbox/worker.js';

export interface SweeperOptions {
  pool: pg.Pool;
  batchSize?: number;
  /** Recorded as the actor id on every expiry this instance performs. */
  instanceId?: string;
  log?: WorkerLogger;
}

/**
 * Expire every open case whose evidence deadline has passed. One short transaction per case:
 * claim it with FOR UPDATE SKIP LOCKED (so concurrent sweepers never pick the same case and
 * never wait on each other), move it to `expired` with its write-off entry, commit.
 *
 * Restart-safe by construction: there is no sweeper state outside the database. A crash
 * mid-case rolls that case back, and the next run simply picks it up again. A case Stripe
 * already settled is not `opened`/`evidence_due`, so it is never touched.
 */
export async function sweepOnce(
  opts: SweeperOptions,
): Promise<{ expired: number[]; failed: number[] }> {
  const instanceId = opts.instanceId ?? `sweeper-${randomUUID().slice(0, 8)}`;
  const expired: number[] = [];
  const failed: number[] = [];
  const limit = opts.batchSize ?? 100;
  while (expired.length + failed.length < limit) {
    const client = await opts.pool.connect();
    let id: number | undefined;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: number }>(
        `SELECT id FROM disputes
          WHERE status IN ('opened', 'evidence_due')
            AND evidence_due_by IS NOT NULL AND evidence_due_by <= now()
            AND NOT (id = ANY ($1::bigint[]))
          ORDER BY evidence_due_by, id
          LIMIT 1
            FOR UPDATE SKIP LOCKED`,
        [failed],
      );
      id = rows[0]?.id;
      if (id === undefined) {
        await client.query('COMMIT');
        break;
      }
      await transitionDispute(client, id, { to: 'expired' }, { type: 'sweeper', id: instanceId });
      await client.query('COMMIT');
      expired.push(id);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (id === undefined) throw err;
      failed.push(id); // do not retry it in this run; the next run will
      opts.log?.error(
        { disputeId: id, err: err instanceof Error ? err.message : String(err) },
        'sweeper failed to expire case',
      );
    } finally {
      client.release();
    }
  }
  if (expired.length > 0)
    opts.log?.info({ expired: expired.length, instanceId }, 'sweeper expired overdue cases');
  return { expired, failed };
}

export async function runSweeper(
  opts: SweeperOptions & { signal: AbortSignal; intervalMs?: number },
): Promise<void> {
  while (!opts.signal.aborted) {
    try {
      await sweepOnce(opts);
    } catch (err) {
      opts.log?.error({ err: err instanceof Error ? err.message : String(err) }, 'sweeper error');
    }
    await sleep(opts.intervalMs ?? 60_000, undefined, { signal: opts.signal }).catch(
      () => undefined,
    );
  }
}
