import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../../src/db/pg.js';
import { disputeEvent } from '../../src/stripe/fixtures.js';
import { sendSignedEvent } from '../../src/stripe/send.js';
import { TEST_SECRET, count, drainOutbox, testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { disputeBalances } from '../support/fixtures.js';

const db = useTestDatabase();
const N = 100;

/**
 * Spec: "fire the same signed webhook N times in parallel (N=100) and assert exactly one
 * dispute, one ledger entry set, correct final balances." Real HTTP on a real port, a pool of
 * 20 real connections, so the inserts genuinely race in Postgres.
 */
describe(`same signed webhook × ${N} in parallel`, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const pool = () => serverPool;
  let serverPool: ReturnType<typeof createPool>;

  beforeAll(async () => {
    serverPool = createPool(db.url, 20);
    app = await testApp(serverPool);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(async () => {
    await app.close();
    await serverPool.end();
  });

  it('records it once, creates exactly one dispute and one entry set, with correct balances', async () => {
    const event = disputeEvent({ amount: 4_200, currency: 'usd', receivedFee: 1_500 });
    const raw = JSON.stringify(event);
    const t = Math.floor(Date.now() / 1000);

    const responses = await Promise.all(
      Array.from({ length: N }, () =>
        sendSignedEvent(baseUrl, TEST_SECRET, event, { rawBody: raw, timestampSec: t }),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual(Array.from({ length: N }, () => 200));
    const dupes = responses.filter((r) => (r.body as { duplicate: boolean }).duplicate).length;
    expect(N - dupes).toBe(1); // exactly one request "won" the insert
    expect(dupes).toBe(N - 1);

    expect(await count(pool(), 'webhook_events')).toBe(1);
    expect(await count(pool(), 'outbox')).toBe(1);

    // Two workers drain concurrently; the single row is processed exactly once.
    const [a, b] = await Promise.all([drainOutbox(pool()), drainOutbox(pool())]);
    expect(a + b).toBe(1);

    expect(await count(pool(), 'disputes')).toBe(1);
    const { rows } = await pool().query<{ id: number; status: string }>(
      'SELECT id, status FROM disputes',
    );
    const dispute = rows[0];
    expect(dispute?.status).toBe('evidence_due');
    expect(await count(pool(), 'journal_entries')).toBe(1);
    expect(await count(pool(), "journal_entries WHERE kind = 'dispute_opened'")).toBe(1);
    expect(await disputeBalances(pool(), dispute?.id ?? -1)).toEqual({
      disputed_funds_held: 4_200,
      dispute_fees: 1_500,
      dispute_losses: 0,
      merchant_balance: -5_700,
    });
    const { rows: tb } = await pool().query<{ net: number }>(
      'SELECT sum(net_cents)::bigint AS net FROM trial_balance',
    );
    expect(tb[0]?.net).toBe(0);
  });

  it('PLAN 3.7: a locally simulated signed charge.dispute.created creates a case with balanced entries', async () => {
    const event = disputeEvent({ currency: 'eur', amount: 999, receivedFee: null }); // fee from config
    const res = await sendSignedEvent(baseUrl, TEST_SECRET, event);
    expect(res.status).toBe(200);
    await drainOutbox(pool());
    const { rows } = await pool().query<{ id: number; currency: string }>(
      'SELECT id, currency FROM disputes WHERE stripe_dispute_id = $1',
      [event.data.object.id],
    );
    expect(rows[0]?.currency).toBe('EUR');
    expect(await disputeBalances(pool(), rows[0]?.id ?? -1)).toEqual({
      disputed_funds_held: 999,
      dispute_fees: 1_500,
      dispute_losses: 0,
      merchant_balance: -2_499,
    });
    const { rows: d } = await pool().query<{ description: string }>(
      "SELECT description FROM journal_entries WHERE dispute_id = $1 AND kind = 'dispute_opened'",
      [rows[0]?.id],
    );
    expect(d[0]?.description).toContain('received fee source: configured_default');
  });
});
