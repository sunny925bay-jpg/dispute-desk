/**
 * Duplicate rejection under replay (docs/BENCHMARKS.md).
 *
 * ONE signed charge.dispute.created event is sent REPLAYS times (default 1000) over 50
 * concurrent connections, exactly as a misbehaving sender or an attacker replaying a captured
 * request would. Expected: every response 200, exactly one {duplicate:false}, everything else
 * {duplicate:true}, exactly one stored event and one outbox row; after the worker runs, exactly
 * one dispute and one ledger entry.
 *
 *   npm run bench:replay -w @dispute-desk/api
 */
import autocannon from 'autocannon';
import { parseFeeDefaults } from '../ledger/fees.js';
import { drain } from '../outbox/worker.js';
import { disputeEvent } from '../stripe/fixtures.js';
import { signStripePayload } from '../stripe/signature.js';
import { isPermanentError, stripeEventHandler } from '../webhooks/handler.js';
import { countRows, settledCount, withBenchServer } from './harness.js';

const REPLAYS = Number(process.env.BENCH_REPLAYS ?? 1000);
const CONNECTIONS = 50;

await withBenchServer(async ({ url, pool, secret }) => {
  const body = JSON.stringify(disputeEvent({ amount: 4_200, currency: 'usd', receivedFee: 1_500 }));
  const signature = signStripePayload(body, secret, Math.floor(Date.now() / 1000));
  let first = 0;
  let duplicates = 0;
  let other = 0;
  const result = await autocannon({
    url: `${url}/webhooks/stripe`,
    method: 'POST',
    connections: CONNECTIONS,
    amount: REPLAYS,
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body,
    setupClient: (client) => {
      client.on('body', (buf: Buffer) => {
        const text = buf.toString();
        if (text.includes('"duplicate":false')) first += 1;
        else if (text.includes('"duplicate":true')) duplicates += 1;
        else other += 1;
      });
    },
  });
  console.log(
    autocannon.printResult(result, { renderLatencyTable: true, renderResultsTable: true }),
  );
  const storedEvents = await settledCount(pool, 'webhook_events');
  const outboxRows = await countRows(pool, 'outbox');
  const processed = await drain({
    pool,
    handler: stripeEventHandler({
      feeDefaults: parseFeeDefaults('{"USD":{"received":1500,"countered":1500}}'),
    }),
    isPermanent: isPermanentError,
  });
  console.log(
    JSON.stringify({
      benchmark: 'duplicate rejection under replay (one event, sent repeatedly)',
      sent: result.requests.total,
      connections: CONNECTIONS,
      '2xx': result['2xx'],
      non2xx: result.non2xx,
      errors: result.errors,
      acceptedAsNew: first,
      rejectedAsDuplicate: duplicates,
      unparsedBodies: other,
      storedEvents,
      outboxRows,
      workerProcessed: processed,
      disputes: await countRows(pool, 'disputes'),
      journalEntries: await countRows(pool, 'journal_entries'),
      trialBalanceNet:
        (
          await pool.query<{ n: number | null }>(
            'SELECT sum(net_cents)::bigint AS n FROM trial_balance',
          )
        ).rows[0]?.n ?? null,
      latencyMs: { p50: result.latency.p50, p99: result.latency.p99, max: result.latency.max },
    }),
  );
});
