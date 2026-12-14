import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pg.js';
import { runWorker } from './outbox/worker.js';
import { runSweeper } from './sweeper/sweeper.js';
import { isPermanentError, stripeEventHandler } from './webhooks/handler.js';

/**
 * Process entry point: HTTP API + outbox worker + deadline sweeper in one process (fits a single
 * free-tier service). The worker and sweeper can each be disabled, and are safe to run in
 * several processes at once.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  if (env.RUN_MIGRATIONS) {
    await migrate({ databaseUrl: env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL });
  }
  const pool = createPool(env.DATABASE_URL, env.DATABASE_POOL_MAX);

  let shuttingDown = false;
  const app = await buildApp({
    pool,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    feeDefaults: env.DISPUTE_FEE_DEFAULTS,
    cookie: { secure: env.COOKIE_SECURE, sameSite: env.COOKIE_SAMESITE },
    isShuttingDown: () => shuttingDown,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    logger: {
      level: env.LOG_LEVEL,
      redact: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.headers["x-csrf-token"]',
        'req.headers["stripe-signature"]',
      ],
    },
  });

  const stop = new AbortController();
  const workerLog = app.log.child({ component: 'outbox-worker' });
  const sweeperLog = app.log.child({ component: 'sweeper' });
  const background = Promise.all([
    env.WORKER_ENABLED
      ? runWorker({
          pool,
          handler: stripeEventHandler({ feeDefaults: env.DISPUTE_FEE_DEFAULTS, log: workerLog }),
          isPermanent: isPermanentError,
          maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
          log: workerLog,
          signal: stop.signal,
          pollMs: env.WORKER_POLL_MS,
        })
      : undefined,
    env.SWEEPER_ENABLED
      ? runSweeper({
          pool,
          log: sweeperLog,
          signal: stop.signal,
          intervalMs: env.SWEEPER_INTERVAL_MS,
        })
      : undefined,
  ]);

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true; // /readyz now answers 503 so a load balancer stops sending us traffic
    app.log.info({ signal, drainMs: env.SHUTDOWN_DRAIN_MS }, 'shutting down');
    stop.abort(); // background loops finish their current item, then exit
    // Keep accepting requests (readiness = 503) for the drain period, then close the listener
    // and wait for every in-flight request to finish.
    if (env.SHUTDOWN_DRAIN_MS > 0) await new Promise((r) => setTimeout(r, env.SHUTDOWN_DRAIN_MS));
    await app.close();
    await background;
    await pool.end();
    app.log.info('shutdown complete');
  };
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      const force = setTimeout(() => {
        app.log.error('shutdown timed out after 25s; exiting');
        process.exit(1);
      }, 25_000);
      force.unref();
      shutdown(sig).then(
        () => process.exit(0),
        (err: unknown) => {
          app.log.error({ err }, 'shutdown failed');
          process.exit(1);
        },
      );
    });
  }

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
