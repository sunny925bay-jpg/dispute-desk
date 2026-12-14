import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pg.js';
import { runWorker } from './outbox/worker.js';
import { isPermanentError, stripeEventHandler } from './webhooks/handler.js';

/**
 * Process entry point: HTTP API + outbox worker in one process (fits a single free-tier
 * service). Either part can be disabled with WORKER_ENABLED=false.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  if (env.RUN_MIGRATIONS) await migrate({ databaseUrl: env.DATABASE_URL });
  const pool = createPool(env.DATABASE_URL, env.DATABASE_POOL_MAX);
  const app = await buildApp({
    pool,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    logger: { level: env.LOG_LEVEL },
  });

  const stop = new AbortController();
  const workerLog = app.log.child({ component: 'outbox-worker' });
  const worker = env.WORKER_ENABLED
    ? runWorker({
        pool,
        handler: stripeEventHandler({ feeDefaults: env.DISPUTE_FEE_DEFAULTS, log: workerLog }),
        isPermanent: isPermanentError,
        maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
        log: workerLog,
        signal: stop.signal,
        pollMs: env.WORKER_POLL_MS,
      })
    : Promise.resolve();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    stop.abort(); // worker finishes its current row, then exits
    await app.close(); // stop accepting connections, drain in-flight requests
    await worker;
    await pool.end();
    app.log.info('shutdown complete');
  };
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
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
