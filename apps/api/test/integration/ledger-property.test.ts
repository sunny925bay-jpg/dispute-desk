import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { setActor, withTransaction } from '../../src/db/pg.js';
import {
  openDispute,
  transitionDispute,
  type DisputeStatus,
} from '../../src/disputes/lifecycle.js';
import { useTestDatabase } from '../support/db.js';
import { TEST_ACTOR, disputeBalances, newDisputeInput, requestFor } from '../support/fixtures.js';
import { ALL_STATUSES, expectedBalances, isLegal, scenarioArb } from '../support/model.js';
import { SQLSTATE, pgCode } from '../support/pg-errors.js';

const db = useTestDatabase();

/**
 * Property tests against real Postgres. fast-check generates several disputes, each with a
 * random sequence of requested target statuses (legal, illegal and repeated), interleaves them,
 * and applies every request in its own transaction. The reference model in test/support/model.ts
 * predicts the outcome independently.
 */
const disputePlanArb = fc.record({
  scenario: scenarioArb,
  requests: fc.array(fc.constantFrom(...ALL_STATUSES), { maxLength: 8 }),
});

const runArb = fc.record({
  disputes: fc.array(disputePlanArb, { minLength: 1, maxLength: 4 }),
  schedule: fc.array(fc.nat(), { maxLength: 40 }),
});

async function feeEntryCounts(disputeId: number) {
  const { rows } = await db.pool.query<{ received: number; countered: number; returned: number }>(
    `SELECT count(*) FILTER (WHERE j.kind = 'dispute_opened'     AND p.amount_cents > 0)::bigint AS received,
            count(*) FILTER (WHERE j.kind = 'evidence_submitted' AND p.amount_cents > 0)::bigint AS countered,
            count(*) FILTER (WHERE p.amount_cents < 0)::bigint                                   AS returned
       FROM postings p
       JOIN journal_entries j ON j.id = p.journal_entry_id
       JOIN ledger_accounts a ON a.id = p.account_id
      WHERE j.dispute_id = $1 AND a.code = 'dispute_fees'`,
    [disputeId],
  );
  const r = rows[0];
  if (!r) throw new Error('no row');
  return r;
}

describe('ledger and state machine properties (real Postgres)', () => {
  it('for any sequential ordering of requests: only legal transitions commit, the trial balance nets to zero, and each fee is expensed and returned at most once', async () => {
    let applied = 0;
    let rejected = 0;
    await fc.assert(
      fc.asyncProperty(runArb, async ({ disputes, schedule }) => {
        // Open every dispute.
        const live = await Promise.all(
          disputes.map(async (plan) => {
            const input = newDisputeInput({
              amountCents: plan.scenario.amountCents,
              currency: plan.scenario.currency,
            });
            const id = await withTransaction(db.pool, (c) =>
              openDispute(
                c,
                input,
                { receivedFeeCents: plan.scenario.receivedFeeCents },
                TEST_ACTOR,
              ),
            );
            return {
              id,
              plan,
              status: 'opened' as DisputeStatus,
              visited: [] as DisputeStatus[],
              next: 0,
            };
          }),
        );

        // Interleave: the schedule picks whose request runs next; leftovers run in order.
        const order = [
          ...schedule.map((n) => n % live.length),
          ...live.flatMap((d, i) => d.plan.requests.map(() => i)),
        ];
        for (const i of order) {
          const d = live[i];
          if (!d) continue;
          const to = d.plan.requests[d.next];
          if (to === undefined) continue;
          d.next += 1;

          const attempt =
            to === 'opened'
              ? // 'opened' is never a legal target; the lifecycle API cannot even express it.
                withTransaction(db.pool, async (c) => {
                  await setActor(c, TEST_ACTOR);
                  await c.query('UPDATE disputes SET status = $2 WHERE id = $1', [d.id, to]);
                })
              : withTransaction(db.pool, (c) =>
                  transitionDispute(
                    c,
                    d.id,
                    requestFor(to, d.plan.scenario.counteredFeeCents),
                    TEST_ACTOR,
                  ),
                );

          if (to === d.status) {
            await attempt; // same status: a no-op, never an error
          } else if (isLegal(d.status, to)) {
            await attempt;
            d.status = to;
            d.visited.push(to);
            applied += 1;
          } else {
            const err: unknown = await attempt.then(
              () => new Error(`illegal ${d.status} -> ${to} was accepted`),
              (e: unknown) => e,
            );
            expect(pgCode(err), String(err)).toBe(SQLSTATE.illegalTransition);
            rejected += 1;
          }
        }

        for (const d of live) {
          const { rows } = await db.pool.query<{ status: DisputeStatus }>(
            'SELECT status FROM disputes WHERE id = $1',
            [d.id],
          );
          expect(rows[0]?.status).toBe(d.status);
          expect(await disputeBalances(db.pool, d.id)).toEqual(
            expectedBalances(d.plan.scenario, d.visited),
          );

          const fees = await feeEntryCounts(d.id);
          expect(fees.received).toBe(d.plan.scenario.receivedFeeCents > 0 ? 1 : 0);
          expect(fees.countered).toBeLessThanOrEqual(1);
          expect(fees.returned).toBeLessThanOrEqual(1);
          if (fees.returned === 1) expect(d.status).toBe('won');
          if (d.status === 'expired') expect(fees.countered).toBe(0);
        }

        const { rows: tb } = await db.pool.query<{ currency: string; net: number }>(
          'SELECT currency, sum(net_cents)::bigint AS net FROM trial_balance GROUP BY currency',
        );
        for (const r of tb) expect(r.net, r.currency).toBe(0);
      }),
      { numRuns: 40 },
    );
    // Guard against a vacuous run: the generator must actually exercise both branches.
    expect(applied).toBeGreaterThan(20);
    expect(rejected).toBeGreaterThan(20);
  });
});

describe('ledger and state machine properties under real concurrency', () => {
  it('concurrent random requests on the same disputes always leave a legal history and a consistent ledger', async () => {
    let applied = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(disputePlanArb, { minLength: 1, maxLength: 3 }), async (plans) => {
        const live = await Promise.all(
          plans.map(async (plan) => {
            const input = newDisputeInput({
              amountCents: plan.scenario.amountCents,
              currency: plan.scenario.currency,
            });
            const id = await withTransaction(db.pool, (c) =>
              openDispute(
                c,
                input,
                { receivedFeeCents: plan.scenario.receivedFeeCents },
                TEST_ACTOR,
              ),
            );
            return { id, plan };
          }),
        );

        // Fire every request of every dispute at once; the pool gives up to 10 real connections.
        const attempts = live.flatMap((d) =>
          d.plan.requests
            .filter((to) => to !== 'opened')
            .map((to) =>
              withTransaction(db.pool, (c) =>
                transitionDispute(
                  c,
                  d.id,
                  requestFor(to, d.plan.scenario.counteredFeeCents),
                  TEST_ACTOR,
                ),
              ),
            ),
        );
        const results = await Promise.allSettled(attempts);
        for (const r of results) {
          if (r.status === 'rejected')
            expect(pgCode(r.reason), String(r.reason)).toBe(SQLSTATE.illegalTransition);
          else if (r.value.changed) applied += 1;
        }

        for (const d of live) {
          // The order the database actually applied, from the audit log.
          const { rows } = await db.pool.query<{
            from_status: DisputeStatus;
            to_status: DisputeStatus;
          }>(
            `SELECT from_status, to_status FROM dispute_events
              WHERE dispute_id = $1 AND type = 'status_changed' ORDER BY id`,
            [d.id],
          );
          let at: DisputeStatus = 'opened';
          for (const r of rows) {
            expect(r.from_status).toBe(at);
            expect(isLegal(r.from_status, r.to_status), `${r.from_status}->${r.to_status}`).toBe(
              true,
            );
            at = r.to_status;
          }
          const visited = rows.map((r) => r.to_status);
          expect(await disputeBalances(db.pool, d.id)).toEqual(
            expectedBalances(d.plan.scenario, visited),
          );
          await db.pool.query('SELECT assert_dispute_ledger_consistent($1)', [d.id]);
          const fees = await feeEntryCounts(d.id);
          expect(fees.countered).toBeLessThanOrEqual(1);
          expect(fees.returned).toBeLessThanOrEqual(1);
        }

        const { rows: tb } = await db.pool.query<{ currency: string; net: number }>(
          'SELECT currency, sum(net_cents)::bigint AS net FROM trial_balance GROUP BY currency',
        );
        for (const r of tb) expect(r.net, r.currency).toBe(0);
      }),
      { numRuns: 25 },
    );
    expect(applied).toBeGreaterThan(10);
  });
});
