import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createPool } from '../../src/db/pg.js';
import { defaultBackoffMs, drain, processOne } from '../../src/outbox/worker.js';
import { PermanentProcessingError } from '../../src/disputes/process-stripe-event.js';
import { disputeEvent } from '../../src/stripe/fixtures.js';
import { StripeEventSchema } from '../../src/stripe/events.js';
import { recordStripeEvent } from '../../src/webhooks/intake.js';
import { count, workerOptions } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';

const db = useTestDatabase();

async function ingest(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const e = disputeEvent();
    await recordStripeEvent(db.pool, StripeEventSchema.parse(e), e);
    ids.push(e.id);
  }
  return ids;
}

async function disputesFor(stripeEventId: string): Promise<number> {
  return count(
    db.pool,
    `disputes d JOIN webhook_events w ON w.payload->'data'->'object'->>'id' = d.stripe_dispute_id
      WHERE w.stripe_event_id = $1`,
    [stripeEventId],
  );
}

async function outboxRow(stripeEventId: string) {
  const { rows } = await db.pool.query<{
    id: number;
    attempts: number;
    processed_at: Date | null;
    dead_at: Date | null;
    last_error: string | null;
    due_in_ms: number;
  }>(
    `SELECT o.id, o.attempts, o.processed_at, o.dead_at, o.last_error,
            (extract(epoch FROM (o.available_at - now())) * 1000)::bigint AS due_in_ms
       FROM outbox o JOIN webhook_events w ON w.id = o.aggregate_id
      WHERE w.stripe_event_id = $1`,
    [stripeEventId],
  );
  const row = rows[0];
  if (!row) throw new Error('no outbox row');
  return row;
}

describe('outbox worker: exactly once under concurrency', () => {
  const pools: pg.Pool[] = [];
  beforeAll(() => {
    // Four workers, each with its own pool: real, separate server connections.
    for (let i = 0; i < 4; i++) pools.push(createPool(db.url, 3));
  });
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it('60 events, 4 concurrent workers: every row handled exactly once', async () => {
    const ids = await ingest(60);
    const calls = new Map<number, number>();
    const perWorker = await Promise.all(
      pools.map((pool) => {
        const base = workerOptions(pool);
        return drain({
          ...base,
          handler: async (client, row) => {
            calls.set(row.id, (calls.get(row.id) ?? 0) + 1);
            await base.handler(client, row);
          },
        });
      }),
    );
    expect(perWorker.reduce((a, b) => a + b, 0)).toBe(60);
    expect(perWorker.filter((n) => n > 0).length).toBeGreaterThan(1); // work really was shared
    expect(calls.size).toBe(60);
    expect([...calls.values()].every((n) => n === 1)).toBe(true);
    expect(await count(db.pool, 'outbox WHERE processed_at IS NOT NULL AND attempts = 1')).toBe(60);
    expect(await count(db.pool, 'webhook_events WHERE processed_at IS NOT NULL')).toBe(60);
    for (const id of ids.slice(0, 5)) expect((await outboxRow(id)).processed_at).not.toBeNull();
    expect(await count(db.pool, 'disputes')).toBe(60);
    expect(await count(db.pool, "dispute_events WHERE type = 'created'")).toBe(60);
  });

  it('a worker that dies mid-transaction releases its claim; another worker then processes the row', async () => {
    const [id] = await ingest(1);
    const victim = await db.connect();
    victim.on('error', () => undefined); // we are about to kill this connection on purpose
    await victim.query('BEGIN');
    await victim.query(
      'SELECT id FROM outbox WHERE processed_at IS NULL AND dead_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED',
    );
    // While the victim holds the lock, another worker skips the row instead of blocking.
    expect(await processOne(workerOptions(db.pool))).toBe(false);
    const { rows } = await victim.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await db.pool.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]);
    await victim.end().catch(() => undefined);
    expect(await processOne(workerOptions(db.pool))).toBe(true);
    expect((await outboxRow(id ?? '')).processed_at).not.toBeNull();
  });
});

describe('outbox worker: retries, backoff and dead letters', () => {
  it('backs off exponentially, capped at 5 minutes', () => {
    expect([1, 2, 3, 4, 10, 20].map(defaultBackoffMs)).toEqual([
      1000, 2000, 4000, 8000, 300_000, 300_000,
    ]);
  });

  it('a transient failure is retried after its backoff and then succeeds; writes are never half-applied', async () => {
    const [id = ''] = await ingest(1);
    let failuresLeft = 2;
    const opts = workerOptions(db.pool, {
      backoffMs: () => 60_000,
      handler: async (client, row) => {
        // Write something first, then fail: the savepoint must discard it.
        await workerOptions(db.pool).handler(client, row);
        if (failuresLeft-- > 0) throw new Error('transient: connection reset');
      },
    });

    expect(await processOne(opts)).toBe(true);
    let row = await outboxRow(id);
    expect(row).toMatchObject({
      attempts: 1,
      processed_at: null,
      dead_at: null,
      last_error: 'Error: transient: connection reset',
    });
    expect(row.due_in_ms).toBeGreaterThan(55_000); // scheduled ~60 s out
    expect(await disputesFor(id)).toBe(0); // the handler's writes were rolled back

    expect(await processOne(opts)).toBe(false); // not due yet: nothing to claim

    // Fast-forward: make it due now.
    await db.pool.query('UPDATE outbox SET available_at = now() WHERE id = $1', [row.id]);
    expect(await processOne(opts)).toBe(true);
    expect((await outboxRow(id)).attempts).toBe(2);
    await db.pool.query('UPDATE outbox SET available_at = now() WHERE id = $1', [row.id]);
    expect(await processOne(opts)).toBe(true);
    row = await outboxRow(id);
    expect(row).toMatchObject({ attempts: 3, last_error: null, dead_at: null });
    expect(row.processed_at).not.toBeNull();
    expect(await disputesFor(id)).toBe(1);
  });

  it('dead-letters after maxAttempts', async () => {
    const [id = ''] = await ingest(1);
    const opts = workerOptions(db.pool, {
      maxAttempts: 3,
      handler: () => Promise.reject(new Error('always fails')),
    });
    for (let i = 0; i < 3; i++) {
      await db.pool.query(
        'UPDATE outbox SET available_at = now() WHERE dead_at IS NULL AND processed_at IS NULL',
      );
      expect(await processOne(opts)).toBe(true);
    }
    const row = await outboxRow(id);
    expect(row.attempts).toBe(3);
    expect(row.dead_at).not.toBeNull();
    expect(row.processed_at).toBeNull();
    await db.pool.query('UPDATE outbox SET available_at = now() WHERE id = $1', [row.id]);
    expect(await processOne(opts)).toBe(false); // dead rows are never claimed again
  });

  it('dead-letters a permanent error on the first attempt', async () => {
    const [id = ''] = await ingest(1);
    await processOne(
      workerOptions(db.pool, {
        handler: () => Promise.reject(new PermanentProcessingError('malformed')),
      }),
    );
    expect(await outboxRow(id)).toMatchObject({
      attempts: 1,
      last_error: 'PermanentProcessingError: malformed',
    });
    expect((await outboxRow(id)).dead_at).not.toBeNull();
  });

  it('a failure AFTER the handler (marking processed) is recorded with the real error and does not starve the queue (review finding 3.2)', async () => {
    const [poison = '', healthy = ''] = await ingest(2);
    await db.pool.query(`
      CREATE FUNCTION test_poison() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.stripe_event_id = '${poison}' AND NEW.processed_at IS NOT NULL THEN
          RAISE EXCEPTION 'simulated failure while marking processed';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_poison BEFORE UPDATE ON webhook_events FOR EACH ROW EXECUTE FUNCTION test_poison();`);
    try {
      const opts = workerOptions(db.pool, { backoffMs: () => 60_000 });
      await drain(opts);
      const p = await outboxRow(poison);
      expect(p.attempts).toBe(1);
      expect(p.processed_at).toBeNull();
      expect(p.last_error).toMatch(/simulated failure while marking processed/);
      expect(p.due_in_ms).toBeGreaterThan(55_000); // backed off, not re-claimed first forever
      expect((await outboxRow(healthy)).processed_at).not.toBeNull(); // the queue kept moving
      expect(await disputesFor(poison)).toBe(0); // its handler's writes were rolled back
    } finally {
      await db.pool.query(
        'DROP TRIGGER test_poison ON webhook_events; DROP FUNCTION test_poison();',
      );
    }
  });

  it('a job blocked on a lock times out into a normal failed attempt (review finding 3.4)', async () => {
    const e = disputeEvent();
    await recordStripeEvent(db.pool, StripeEventSchema.parse(e), e);
    const blocker = await db.connect();
    try {
      // Hold the advisory lock the handler needs for this Stripe dispute.
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        e.data.object.id,
      ]);
      const started = Date.now();
      expect(
        await processOne(workerOptions(db.pool, { lockTimeoutMs: 200, backoffMs: () => 60_000 })),
      ).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
      const row = await outboxRow(e.id);
      expect(row.attempts).toBe(1);
      expect(row.last_error).toMatch(/lock timeout/);
    } finally {
      await blocker.query('ROLLBACK');
    }
  });

  it('drain stops when its signal is aborted', async () => {
    await ingest(3);
    const ctl = new AbortController();
    ctl.abort();
    expect(await drain({ ...workerOptions(db.pool), signal: ctl.signal })).toBe(0);
    await drain(workerOptions(db.pool)); // leave the queue empty for later tests
  });

  it('a deferred ledger violation inside the handler is caught as a failed attempt, not a stuck row', async () => {
    const [id = ''] = await ingest(1);
    const opts = workerOptions(db.pool, {
      handler: async (client) => {
        // An unbalanced entry: only detectable by the DEFERRED constraint trigger.
        const { rows } = await client.query<{ id: number }>(
          "INSERT INTO journal_entries (kind, description) VALUES ('adjustment', 'bad') RETURNING id",
        );
        await client.query(
          `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
           SELECT $1, id, 'USD', 5 FROM ledger_accounts WHERE code = 'merchant_balance'`,
          [rows[0]?.id],
        );
      },
    });
    expect(await processOne(opts)).toBe(true);
    const row = await outboxRow(id);
    expect(row.attempts).toBe(1);
    expect(row.processed_at).toBeNull();
    expect(row.last_error).toMatch(/at least 2 are required|unbalanced/);
    expect(await count(db.pool, "journal_entries WHERE description = 'bad'")).toBe(0);
  });
});
