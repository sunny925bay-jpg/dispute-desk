import pg from 'pg';

/**
 * Parse Postgres bigint (int8) as a JS number, but only if it is exactly representable.
 * Money is stored as bigint cents; silently rounding a value above 2^53 would corrupt it,
 * so we throw instead. (2^53 cents is about 90 trillion dollars.)
 */
export function parseSafeInt8(text: string): number {
  const n = Number(text);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`int8 value ${text} is outside the safe integer range`);
  }
  return n;
}

pg.types.setTypeParser(pg.types.builtins.INT8, parseSafeInt8);

/**
 * The only way the app (and tests) should create a pool: importing this module is what
 * registers the safe int8 parser above, so going through here guarantees it is in place.
 */
export function createPool(
  connectionString: string,
  max = 10,
  onIdleError: (err: Error) => void = (err) => {
    console.error(
      JSON.stringify({ level: 'error', msg: 'idle database connection error', err: err.message }),
    );
  },
): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // An idle pooled connection can die (database restart, failover, network blip). pg emits that
  // on the pool; with no listener, Node treats it as an uncaught error and the process crashes.
  // The pool discards the dead connection by itself, so logging is all that is needed.
  pool.on('error', onIdleError);
  return pool;
}

/** A dedicated, unpooled connection (also guaranteed to use the safe int8 parser). */
export async function connectClient(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

export type Queryable = Pick<pg.ClientBase, 'query'>;

export type ActorType = 'stripe_webhook' | 'sweeper' | 'agent' | 'system';

/** Who or what caused a change. Recorded by the database on every audited write. */
export interface Actor {
  type: ActorType;
  id: string;
  /** What triggered it, e.g. a Stripe event id. */
  cause?: string;
}

/** Set the transaction-local actor read by the database's audit triggers. */
export async function setActor(client: Queryable, actor: Actor): Promise<void> {
  await client.query(
    `SELECT set_config('dispute_desk.actor_type', $1, true),
            set_config('dispute_desk.actor_id', $2, true),
            set_config('dispute_desk.cause', $3, true)`,
    [actor.type, actor.id, actor.cause ?? ''],
  );
}

/**
 * Run `fn` in a transaction on a dedicated pooled connection. Commits on success, rolls back on
 * any error (including deferred constraint failures raised by COMMIT itself).
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
      // Unknown connection state: destroy it rather than return it to the pool.
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Run several reads against ONE consistent snapshot (REPEATABLE READ, READ ONLY), so related
 * results (e.g. a case's version and its ledger) cannot come from different moments.
 */
export async function readSnapshot<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => {
      broken = e instanceof Error ? e : new Error(String(e));
    });
    throw err;
  } finally {
    client.release(broken);
  }
}
