/**
 * Webhook intake latency and throughput (docs/BENCHMARKS.md).
 *
 * Every request is a DISTINCT, correctly signed charge.dispute.created event (new event id), so
 * each one does the full intake: HMAC verification over the raw body, Zod validation, and a
 * transaction inserting webhook_events + outbox. 10 connections, 3 s warm-up, then 15 s measured.
 *
 *   npm run bench:intake -w @dispute-desk/api
 */
import autocannon from 'autocannon';
import { disputeEvent } from '../stripe/fixtures.js';
import { signStripePayload } from '../stripe/signature.js';
import { settledCount, withBenchServer } from './harness.js';

const CONNECTIONS = Number(process.env.BENCH_CONNECTIONS ?? 10);
const DURATION = Number(process.env.BENCH_DURATION ?? 15);

function signedRequest(secret: string): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(disputeEvent());
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripePayload(body, secret, Math.floor(Date.now() / 1000)),
    },
  };
}

async function run(url: string, secret: string, duration: number): Promise<autocannon.Result> {
  return autocannon({
    url: `${url}/webhooks/stripe`,
    method: 'POST',
    connections: CONNECTIONS,
    duration,
    requests: [
      {
        method: 'POST',
        setupRequest: (req) => ({ ...req, ...signedRequest(secret) }),
      },
    ],
  });
}

await withBenchServer(async ({ url, pool, secret }) => {
  await run(url, secret, 3); // warm-up (JIT, connection pool); not reported
  const before = await settledCount(pool, 'webhook_events');
  const result = await run(url, secret, DURATION);
  const stored = (await settledCount(pool, 'webhook_events')) - before;
  console.log(
    autocannon.printResult(result, { renderLatencyTable: true, renderResultsTable: true }),
  );
  const ok = result['2xx'];
  console.log(
    JSON.stringify({
      benchmark: 'webhook intake (distinct signed events)',
      connections: CONNECTIONS,
      durationSec: DURATION,
      requests: result.requests.total,
      '2xx': ok,
      non2xx: result.non2xx,
      errors: result.errors,
      timeouts: result.timeouts,
      throughputReqPerSec: { mean: result.requests.average, p50: result.requests.p50 },
      latencyMs: {
        p50: result.latency.p50,
        p90: result.latency.p90,
        p99: result.latency.p99,
        max: result.latency.max,
        mean: result.latency.average,
      },
      // Correctness check. Every 2xx left a stored event; the only extra rows are requests that
      // were still in flight when autocannon stopped counting (at most one per connection),
      // which the server completed and committed after the clock ran out.
      storedEvents: stored,
      inFlightAtStop: stored - ok,
      storedConsistent: stored >= ok && stored - ok <= CONNECTIONS,
    }),
  );
});
