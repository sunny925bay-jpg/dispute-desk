import { describe, expect, it } from 'vitest';
import {
  DISPUTE_STATUSES,
  canTransition,
  type DisputeStatus,
} from '../../src/disputes/state-machine.js';
import { useTestDatabase } from '../support/db.js';

const db = useTestDatabase();

describe('TypeScript state machine vs the database', () => {
  it('has the same statuses as the dispute_status enum, in the same order', async () => {
    const { rows } = await db.pool.query<{ s: string }>(
      'SELECT unnest(enum_range(NULL::dispute_status))::text AS s',
    );
    expect(rows.map((r) => r.s)).toEqual([...DISPUTE_STATUSES]);
  });

  it('agrees with dispute_transition_allowed() on all 36 pairs', async () => {
    const { rows } = await db.pool.query<{ f: DisputeStatus; t: DisputeStatus; ok: boolean }>(
      `SELECT f, t, dispute_transition_allowed(f, t) AS ok
         FROM unnest(enum_range(NULL::dispute_status)) f,
              unnest(enum_range(NULL::dispute_status)) t`,
    );
    expect(rows).toHaveLength(36);
    for (const r of rows) expect(canTransition(r.f, r.t), `${r.f}->${r.t}`).toBe(r.ok);
  });
});
