import { readdirSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { MIGRATIONS_DIR, MIGRATIONS_TABLE } from '../db/migrate.js';

export interface OpsOptions {
  pool: pg.Pool;
  isShuttingDown: () => boolean;
}

/**
 * pool.connect() with a deadline that never leaks: if the deadline wins, the pending connect is
 * still awaited in the background and its client released the moment it arrives. (A naive
 * Promise.race would orphan that client, and repeated probes against a saturated pool would
 * drain the pool for good while /healthz stayed green.)
 */
export async function connectWithin(pool: pg.Pool, ms: number): Promise<pg.PoolClient | Error> {
  let timer: NodeJS.Timeout | undefined;
  const pending = pool.connect();
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => {
      resolve(new Error(`db connect timeout after ${String(ms)} ms`));
    }, ms);
  });
  const winner = await Promise.race([pending, timeout]).catch((err: unknown) =>
    err instanceof Error ? err : new Error(String(err)),
  );
  clearTimeout(timer);
  if (winner instanceof Error) {
    pending.then(
      (late) => {
        late.release();
      },
      () => undefined,
    );
  }
  return winner;
}

const EXPECTED_MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).length;

/**
 * /healthz: the process is up (liveness; never touches the database).
 * /readyz:  the process can serve traffic: not shutting down, database reachable within 2 s,
 *           and every migration in this build applied. 503 otherwise (load balancers stop
 *           routing; it is not a reason to restart).
 */
export function opsRoutes(app: FastifyInstance, opts: OpsOptions): void {
  app.get('/healthz', () => ({ status: 'ok' }));

  app.get('/readyz', async (req, reply) => {
    if (opts.isShuttingDown()) return reply.code(503).send({ status: 'shutting_down' });
    const client = await connectWithin(opts.pool, 2_000);
    if (client instanceof Error) {
      req.log.warn({ err: client.message }, 'readiness: database unreachable');
      return reply.code(503).send({ status: 'database_unreachable' });
    }
    try {
      await client.query("SET statement_timeout = '2s'");
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::bigint AS n FROM ${MIGRATIONS_TABLE}`,
      );
      const applied = rows[0]?.n ?? 0;
      if (applied < EXPECTED_MIGRATIONS) {
        return await reply
          .code(503)
          .send({ status: 'migrations_pending', applied, expected: EXPECTED_MIGRATIONS });
      }
      return { status: 'ready', migrations: applied };
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'readiness check failed');
      return await reply.code(503).send({ status: 'database_error' });
    } finally {
      await client.query('RESET statement_timeout').catch(() => undefined);
      client.release();
    }
  });
}
