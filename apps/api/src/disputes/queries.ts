import type { Queryable } from '../db/pg.js';
import { ACCOUNT } from '../ledger/types.js';
import { canTransition, type DisputeStatus } from './state-machine.js';
import { InvalidCursorError, NotFoundError } from './errors.js';

export interface DisputeSummary {
  id: number;
  stripeDisputeId: string;
  stripeChargeId: string;
  amount: { amountCents: number; currency: string };
  reason: string;
  status: DisputeStatus;
  evidenceDueBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

interface DisputeRow {
  id: number;
  stripe_dispute_id: string;
  stripe_charge_id: string;
  amount_cents: number;
  currency: string;
  reason: string;
  status: DisputeStatus;
  evidence_due_by: Date | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}

const COLUMNS = `id, stripe_dispute_id, stripe_charge_id, amount_cents, currency, reason, status,
                 evidence_due_by, created_at, updated_at, version`;

function toSummary(r: DisputeRow): DisputeSummary {
  return {
    id: r.id,
    stripeDisputeId: r.stripe_dispute_id,
    stripeChargeId: r.stripe_charge_id,
    amount: { amountCents: r.amount_cents, currency: r.currency },
    reason: r.reason,
    status: r.status,
    evidenceDueBy: r.evidence_due_by?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    version: r.version,
  };
}

/** Escape LIKE wildcards so a search for "50%" matches literally. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface ListQuery {
  statuses?: DisputeStatus[] | undefined;
  q?: string | undefined;
  limit: number;
  /** Opaque cursor from a previous page (the last id seen). */
  cursor?: string | undefined;
}

export function encodeCursor(id: number): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): number | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'id' in parsed &&
      Number.isSafeInteger(parsed.id)
    ) {
      return parsed.id as number;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Keyset pagination on `id DESC` (newest first). Keyset rather than OFFSET: stable under
 * concurrent inserts (no duplicates or gaps between pages) and O(limit) per page.
 */
export async function listDisputes(
  db: Queryable,
  query: ListQuery,
): Promise<{ items: DisputeSummary[]; nextCursor: string | null }> {
  const after = query.cursor === undefined ? null : decodeCursor(query.cursor);
  // A corrupted cursor is an error, not "page 1": silently restarting would repeat rows.
  if (query.cursor !== undefined && after === null)
    throw new InvalidCursorError('cursor is not valid');
  const { rows } = await db.query<DisputeRow>(
    `SELECT ${COLUMNS} FROM disputes
      WHERE ($1::dispute_status[] IS NULL OR status = ANY ($1::dispute_status[]))
        AND ($2::text IS NULL
             OR stripe_dispute_id ILIKE $2 OR stripe_charge_id ILIKE $2 OR reason ILIKE $2)
        AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC
      LIMIT $4`,
    [
      query.statuses && query.statuses.length > 0 ? query.statuses : null,
      query.q ? likePattern(query.q) : null,
      after,
      query.limit + 1,
    ],
  );
  const page = rows.slice(0, query.limit).map(toSummary);
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.id) : null,
  };
}

export interface DisputeDetail {
  dispute: DisputeSummary;
  timeline: {
    id: number;
    type: string;
    fromStatus: DisputeStatus | null;
    toStatus: DisputeStatus | null;
    actorType: string;
    actorId: string;
    cause: string | null;
    data: unknown;
    createdAt: string;
  }[];
  ledger: {
    id: number;
    kind: string;
    description: string;
    createdAt: string;
    postings: { account: string; currency: string; amountCents: number }[];
  }[];
  refunded: { amountCents: number; currency: string };
  refundable: { amountCents: number; currency: string };
  allowedActions: { submitEvidence: boolean; refund: boolean };
}

export const REFUNDABLE_STATUSES: readonly DisputeStatus[] = [
  'opened',
  'evidence_due',
  'submitted',
  'won',
];

export async function getDisputeDetail(db: Queryable, id: number): Promise<DisputeDetail> {
  const { rows } = await db.query<DisputeRow>(`SELECT ${COLUMNS} FROM disputes WHERE id = $1`, [
    id,
  ]);
  const row = rows[0];
  if (!row) throw new NotFoundError(`dispute ${id} not found`);

  const events = await db.query<{
    id: number;
    type: string;
    from_status: DisputeStatus | null;
    to_status: DisputeStatus | null;
    actor_type: string;
    actor_id: string;
    cause: string | null;
    data: unknown;
    created_at: Date;
  }>(
    `SELECT id, type, from_status, to_status, actor_type, actor_id, cause, data, created_at
       FROM dispute_events WHERE dispute_id = $1 ORDER BY id`,
    [id],
  );

  const postings = await db.query<{
    entry_id: number;
    kind: string;
    description: string;
    created_at: Date;
    account: string;
    currency: string;
    amount_cents: number;
  }>(
    `SELECT j.id AS entry_id, j.kind, j.description, j.created_at, a.code AS account, p.currency, p.amount_cents
       FROM journal_entries j
       JOIN postings p ON p.journal_entry_id = j.id
       JOIN ledger_accounts a ON a.id = p.account_id
      WHERE j.dispute_id = $1
      ORDER BY j.id, p.id`,
    [id],
  );
  const ledger: DisputeDetail['ledger'] = [];
  let refunded = 0;
  for (const p of postings.rows) {
    let entry = ledger.at(-1);
    if (entry?.id !== p.entry_id) {
      entry = {
        id: p.entry_id,
        kind: p.kind,
        description: p.description,
        createdAt: p.created_at.toISOString(),
        postings: [],
      };
      ledger.push(entry);
    }
    entry.postings.push({ account: p.account, currency: p.currency, amountCents: p.amount_cents });
    if (p.account === ACCOUNT.customerRefunds) refunded += p.amount_cents;
  }

  const refundAllowed = REFUNDABLE_STATUSES.includes(row.status);
  const remaining = refundAllowed ? row.amount_cents - refunded : 0;
  return {
    dispute: toSummary(row),
    timeline: events.rows.map((e) => ({
      id: e.id,
      type: e.type,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      actorType: e.actor_type,
      actorId: e.actor_id,
      cause: e.cause,
      data: e.data,
      createdAt: e.created_at.toISOString(),
    })),
    ledger,
    refunded: { amountCents: refunded, currency: row.currency },
    refundable: { amountCents: remaining, currency: row.currency },
    allowedActions: {
      submitEvidence: canTransition(row.status, 'submitted'),
      refund: remaining > 0,
    },
  };
}
