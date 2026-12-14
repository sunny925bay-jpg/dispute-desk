import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertAdmin } from '../../src/auth/sessions.js';
import { createPool } from '../../src/db/pg.js';
import { runWorker } from '../../src/outbox/worker.js';
import { seedDemo } from '../../src/scripts/seed.js';
import { TEST_SECRET, count, testApp, workerOptions } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';

const db = useTestDatabase();
const ADMIN = { username: 'seed-admin', password: 'seed admin password' };

/**
 * PLAN 6.3: the seed script creates its demo data through the REAL code path (signed webhooks
 * over HTTP -> intake -> outbox -> worker, then the REST API), never by writing tables.
 */
describe('seed script', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const stop = new AbortController();
  let worker: Promise<void>;
  let pool: ReturnType<typeof createPool>;

  beforeAll(async () => {
    pool = createPool(db.url, 10);
    app = await testApp(pool);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    await upsertAdmin(pool, ADMIN.username, ADMIN.password);
    worker = runWorker({ ...workerOptions(pool), signal: stop.signal, pollMs: 50 });
  });
  afterAll(async () => {
    stop.abort();
    await worker;
    await app.close();
    await pool.end();
  });

  it('creates 12 cases in every state, a note and a refund, all through webhooks and the API', async () => {
    const r = await seedDemo({ baseUrl, secret: TEST_SECRET, admin: ADMIN, tag: 'it' });
    expect(r).toEqual({ cases: 12, eventsSent: 18 });
    const { rows } = await pool.query<{ status: string; n: number }>(
      "SELECT status, count(*)::bigint AS n FROM disputes WHERE stripe_dispute_id LIKE 'dp_seedit%' GROUP BY status ORDER BY status",
    );
    expect(Object.fromEntries(rows.map((x) => [x.status, x.n]))).toEqual({
      evidence_due: 7,
      expired: 1,
      lost: 1,
      opened: 1,
      submitted: 1,
      won: 1,
    });
    // Every case arrived as signed webhooks: 12 "created" + 6 follow-ups, one stored row each...
    expect(await count(pool, "webhook_events WHERE stripe_event_id LIKE 'evt_seedit%'")).toBe(18);
    // ...and the agent actions went through the API (attributed to the admin).
    expect(
      await count(pool, "dispute_events WHERE type = 'note_added' AND actor_id = $1", [
        ADMIN.username,
      ]),
    ).toBe(1);
    expect(
      await count(pool, "dispute_events WHERE type = 'refund_issued' AND actor_id = $1", [
        ADMIN.username,
      ]),
    ).toBe(1);
    const { rows: tb } = await pool.query<{ net: number }>(
      'SELECT sum(net_cents)::bigint AS net FROM trial_balance',
    );
    expect(tb[0]?.net).toBe(0);
  });

  it('is idempotent: running it again changes nothing', async () => {
    const snapshot = async () =>
      (
        await pool.query<{ fp: string }>(
          `SELECT md5(
             (SELECT string_agg(d::text, ',' ORDER BY id) FROM disputes d) ||
             (SELECT string_agg(p::text, ',' ORDER BY id) FROM postings p) ||
             (SELECT string_agg(e::text, ',' ORDER BY id) FROM dispute_events e)) AS fp`,
        )
      ).rows[0]?.fp;
    const before = await snapshot();
    await seedDemo({ baseUrl, secret: TEST_SECRET, admin: ADMIN, tag: 'it' });
    expect(await snapshot()).toBe(before);
  });
});
