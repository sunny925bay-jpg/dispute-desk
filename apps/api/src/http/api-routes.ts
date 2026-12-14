import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { addNote, issuePartialRefund, submitEvidence } from '../disputes/actions.js';
import { getDisputeDetail, listDisputes } from '../disputes/queries.js';
import { DISPUTE_STATUSES } from '../disputes/state-machine.js';
import type { FeeDefaults } from '../ledger/fees.js';
import { trialBalance } from '../ledger/repository.js';
import { readSnapshot } from '../db/pg.js';
import { requireAuth } from './auth.js';

export interface ApiOptions {
  pool: pg.Pool;
  feeDefaults: FeeDefaults;
}

// Plain decimal ids only ("1e0", "0x1", "01" are rejected rather than coerced).
const IdParams = z.strictObject({
  id: z
    .string()
    .regex(/^[1-9]\d{0,15}$/, 'must be a positive integer id')
    .transform(Number)
    .pipe(z.number().max(Number.MAX_SAFE_INTEGER)),
});

/** Free text from users. Postgres text cannot hold U+0000, so reject it as a 400, not a 500. */
function text(min: number, max: number) {
  return z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((s) => !s.includes('\u0000'), 'must not contain NUL characters');
}

const ListQuery = z.strictObject({
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',').filter(Boolean) : undefined))
    .pipe(z.array(z.enum(DISPUTE_STATUSES)).max(6).optional()),
  q: text(0, 100)
    .optional()
    .transform((s) => (s === '' ? undefined : s)),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
});

const Version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const SubmitBody = z.strictObject({ expectedVersion: Version });
const RefundBody = z.strictObject({
  expectedVersion: Version,
  amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  note: text(1, 500),
});
const NoteBody = z.strictObject({ body: text(1, 2000) });

/** The authenticated JSON API under /api. Every route calls requireAuth (401/403). */
export function apiRoutes(app: FastifyInstance, opts: ApiOptions): void {
  const { pool } = opts;
  const actorFor = (username: string) => ({ type: 'agent' as const, id: username });

  app.get('/api/disputes', async (req) => {
    requireAuth(req);
    const q = ListQuery.parse(req.query);
    return listDisputes(pool, { statuses: q.status, q: q.q, limit: q.limit, cursor: q.cursor });
  });

  app.get('/api/disputes/:id', async (req) => {
    requireAuth(req);
    const { id } = IdParams.parse(req.params);
    return readSnapshot(pool, (c) => getDisputeDetail(c, id));
  });

  app.post('/api/disputes/:id/notes', async (req, reply) => {
    const user = requireAuth(req);
    const { id } = IdParams.parse(req.params);
    const { body } = NoteBody.parse(req.body);
    const note = await addNote(pool, id, body, actorFor(user.username));
    return reply.code(201).send(note);
  });

  app.post('/api/disputes/:id/submit-evidence', async (req) => {
    const user = requireAuth(req);
    const { id } = IdParams.parse(req.params);
    const { expectedVersion } = SubmitBody.parse(req.body);
    await submitEvidence(pool, id, expectedVersion, actorFor(user.username), opts.feeDefaults);
    return readSnapshot(pool, (c) => getDisputeDetail(c, id));
  });

  app.post('/api/disputes/:id/refunds', async (req, reply) => {
    const user = requireAuth(req);
    const { id } = IdParams.parse(req.params);
    const body = RefundBody.parse(req.body);
    await issuePartialRefund(
      pool,
      id,
      body.expectedVersion,
      body.amountCents,
      body.note,
      actorFor(user.username),
    );
    return reply.code(201).send(await readSnapshot(pool, (c) => getDisputeDetail(c, id)));
  });

  app.get('/api/ledger/trial-balance', async (req) => {
    requireAuth(req);
    const rows = await trialBalance(pool);
    const totals = new Map<
      string,
      { currency: string; debitCents: number; creditCents: number; netCents: number }
    >();
    for (const r of rows) {
      const t = totals.get(r.currency) ?? {
        currency: r.currency,
        debitCents: 0,
        creditCents: 0,
        netCents: 0,
      };
      t.debitCents += r.debitCents;
      t.creditCents += r.creditCents;
      t.netCents += r.netCents;
      totals.set(r.currency, t);
    }
    const byCurrency = [...totals.values()];
    return { rows, totals: byCurrency, balanced: byCurrency.every((t) => t.netCents === 0) };
  });

  app.get('/api/admin/dead-letters', async (req) => {
    requireAuth(req);
    const { rows } = await pool.query<{
      outboxId: number;
      stripeEventId: string;
      type: string;
      attempts: number;
      lastError: string | null;
      deadAt: Date;
    }>(
      `SELECT o.id AS "outboxId", w.stripe_event_id AS "stripeEventId", w.type, o.attempts,
              o.last_error AS "lastError", o.dead_at AS "deadAt"
         FROM outbox o JOIN webhook_events w ON w.id = o.aggregate_id
        WHERE o.dead_at IS NOT NULL ORDER BY o.dead_at DESC LIMIT 100`,
    );
    return { items: rows };
  });
}
