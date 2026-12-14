import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../../src/app.js';
import { parseFeeDefaults } from '../../src/ledger/fees.js';
import { drain, type WorkerOptions } from '../../src/outbox/worker.js';
import { signStripePayload } from '../../src/stripe/signature.js';
import { isPermanentError, stripeEventHandler } from '../../src/webhooks/handler.js';

export const TEST_SECRET = 'whsec_integration_test_secret';

/** Test fixtures only; not real Stripe prices. */
export const TEST_FEES = parseFeeDefaults(
  JSON.stringify({
    USD: { received: 1500, countered: 1500 },
    EUR: { received: 1500, countered: 1500 },
    JPY: { received: 2000, countered: 2000 },
  }),
);

export async function testApp(pool: pg.Pool): Promise<FastifyInstance> {
  return buildApp({ pool, webhookSecret: TEST_SECRET });
}

export function workerOptions(pool: pg.Pool, over: Partial<WorkerOptions> = {}): WorkerOptions {
  return {
    pool,
    handler: stripeEventHandler({ feeDefaults: TEST_FEES }),
    isPermanent: isPermanentError,
    backoffMs: () => 0, // tests control time explicitly where it matters
    ...over,
  };
}

export async function drainOutbox(
  pool: pg.Pool,
  over: Partial<WorkerOptions> = {},
): Promise<number> {
  return drain(workerOptions(pool, over));
}

/** Inject a signed webhook request (no network). */
export async function postEvent(
  app: FastifyInstance,
  event: unknown,
  opts: { secret?: string; rawBody?: string; timestampSec?: number; signature?: string } = {},
) {
  const raw = opts.rawBody ?? JSON.stringify(event);
  const t = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  return app.inject({
    method: 'POST',
    url: '/webhooks/stripe',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': opts.signature ?? signStripePayload(raw, opts.secret ?? TEST_SECRET, t),
    },
    payload: raw,
  });
}

export async function count(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::bigint AS n FROM ${sql}`,
    params,
  );
  return rows[0]?.n ?? -1;
}
