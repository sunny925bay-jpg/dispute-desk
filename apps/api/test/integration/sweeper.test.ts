import { describe, expect, it } from 'vitest';
import { transitionDispute } from '../../src/disputes/lifecycle.js';
import { disputeEvent } from '../../src/stripe/fixtures.js';
import { sweepOnce } from '../../src/sweeper/sweeper.js';
import { count, drainOutbox } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { deliver, disputeViaWebhook } from '../support/deliver.js';
import { disputeBalances } from '../support/fixtures.js';
import { StripeEventSchema } from '../../src/stripe/events.js';
import { recordStripeEvent } from '../../src/webhooks/intake.js';
import { setActor } from '../../src/db/pg.js';

const db = useTestDatabase();

const PAST = () => Math.floor(Date.now() / 1000) - 3600;
const FUTURE = () => Math.floor(Date.now() / 1000) + 86_400;

async function statusOf(id: number): Promise<string> {
  const { rows } = await db.pool.query<{ status: string }>(
    'SELECT status FROM disputes WHERE id = $1',
    [id],
  );
  return rows[0]?.status ?? 'missing';
}

const expiryEvents = (id: number) =>
  count(
    db.pool,
    "dispute_events WHERE dispute_id = $1 AND type = 'status_changed' AND to_status = 'expired'",
    [id],
  );

describe('deadline sweeper', () => {
  it('expires overdue open cases (with the write-off) and leaves everything else alone', async () => {
    const overdue = await disputeViaWebhook(db.pool, { dueBy: PAST(), amount: 7_000 });
    const notYet = await disputeViaWebhook(db.pool, { dueBy: FUTURE() });
    const noDeadline = await disputeViaWebhook(db.pool, { dueBy: 0 });
    const submitted = await disputeViaWebhook(db.pool, {
      dueBy: PAST(),
      then: [{ status: 'under_review', submissionCount: 1, dueBy: PAST() }],
    });
    const result = await sweepOnce({ pool: db.pool, instanceId: 'sweeper-test' });
    expect(result.expired).toContain(overdue.id);
    expect(result.failed).toEqual([]);
    expect(await statusOf(overdue.id)).toBe('expired');
    expect(await statusOf(notYet.id)).toBe('evidence_due');
    expect(await statusOf(noDeadline.id)).toBe('opened');
    expect(await statusOf(submitted.id)).toBe('submitted');
    expect(await disputeBalances(db.pool, overdue.id)).toMatchObject({
      disputed_funds_held: 0,
      dispute_losses: 7_000,
    });
    const { rows } = await db.pool.query<{ actor_type: string; actor_id: string }>(
      "SELECT actor_type, actor_id FROM dispute_events WHERE dispute_id = $1 AND to_status = 'expired'",
      [overdue.id],
    );
    expect(rows).toEqual([{ actor_type: 'sweeper', actor_id: 'sweeper-test' }]);
  });

  it('running it again is a no-op', async () => {
    await sweepOnce({ pool: db.pool });
    expect((await sweepOnce({ pool: db.pool })).expired).toEqual([]);
  });

  it('two sweepers at once expire each overdue case exactly once', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 30; i++) ids.push((await disputeViaWebhook(db.pool, { dueBy: PAST() })).id);
    const [a, b] = await Promise.all([
      sweepOnce({ pool: db.pool, instanceId: 'sweeper-a' }),
      sweepOnce({ pool: db.pool, instanceId: 'sweeper-b' }),
    ]);
    const all = [...a.expired, ...b.expired];
    expect(new Set(all).size).toBe(all.length); // no case expired by both
    for (const id of ids) {
      expect(await statusOf(id)).toBe('expired');
      expect(await expiryEvents(id)).toBe(1);
      expect(
        await count(
          db.pool,
          "journal_entries WHERE dispute_id = $1 AND kind = 'funds_written_off'",
          [id],
        ),
      ).toBe(1);
    }
  });

  it('restart safety: a sweeper that crashes mid-case leaves nothing half-done; the next run finishes it', async () => {
    const { id } = await disputeViaWebhook(db.pool, { dueBy: PAST() });
    const crashing = await db.connect();
    crashing.on('error', () => undefined);
    await crashing.query('BEGIN');
    await crashing.query('SELECT id FROM disputes WHERE id = $1 FOR UPDATE SKIP LOCKED', [id]);
    await transitionDispute(
      crashing,
      id,
      { to: 'expired' },
      { type: 'sweeper', id: 'about-to-crash' },
    );
    // While it holds the case, another sweeper skips it rather than waiting or double-processing.
    expect((await sweepOnce({ pool: db.pool })).expired).not.toContain(id);
    const { rows } = await crashing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await db.pool.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]); // the crash
    await crashing.end().catch(() => undefined);

    expect(await statusOf(id)).toBe('evidence_due'); // nothing from the crashed run survived
    expect((await sweepOnce({ pool: db.pool })).expired).toContain(id); // "after restart"
    expect(await expiryEvents(id)).toBe(1);
  });

  it('ADR-003 at the event level: sweeper first, then Stripe lost: one write-off, case stays expired', async () => {
    const { id, stripeDisputeId } = await disputeViaWebhook(db.pool, {
      dueBy: PAST(),
      amount: 5_000,
    });
    await sweepOnce({ pool: db.pool });
    const afterSweep = await disputeBalances(db.pool, id);
    await deliver(db.pool, [
      disputeEvent({
        disputeId: stripeDisputeId,
        type: 'charge.dispute.closed',
        status: 'lost',
        submissionCount: 0,
        amount: 5_000,
      }),
    ]);
    expect(await statusOf(id)).toBe('expired');
    expect(await disputeBalances(db.pool, id)).toEqual(afterSweep);
    expect(
      await count(db.pool, "journal_entries WHERE dispute_id = $1 AND kind = 'funds_written_off'", [
        id,
      ]),
    ).toBe(1);
  });

  it('ADR-003 the other way round: Stripe lost first, then the sweeper finds nothing to do', async () => {
    const { id, stripeDisputeId } = await disputeViaWebhook(db.pool, { dueBy: PAST() });
    await deliver(db.pool, [
      disputeEvent({
        disputeId: stripeDisputeId,
        type: 'charge.dispute.closed',
        status: 'lost',
        submissionCount: 0,
      }),
    ]);
    expect(await statusOf(id)).toBe('expired');
    expect((await sweepOnce({ pool: db.pool })).expired).not.toContain(id);
    expect(await expiryEvents(id)).toBe(1);
  });

  it('sweeper racing a Stripe under_review for the same overdue case: always one consistent outcome', async () => {
    for (let i = 0; i < 10; i++) {
      const { id, stripeDisputeId } = await disputeViaWebhook(db.pool, { dueBy: PAST() });
      const ev = disputeEvent({
        disputeId: stripeDisputeId,
        type: 'charge.dispute.updated',
        status: 'under_review',
        submissionCount: 1,
        dueBy: PAST(),
      });
      await recordStripeEvent(db.pool, StripeEventSchema.parse(ev), ev);
      await Promise.all([sweepOnce({ pool: db.pool }), drainOutbox(db.pool)]);
      const status = await statusOf(id);
      expect(['submitted', 'expired']).toContain(status);
      // Whichever won, the ledger agrees with the state (raises if not).
      await db.pool.query('SELECT assert_dispute_ledger_consistent($1)', [id]);
      if (status === 'expired') {
        // Stripe says evidence was submitted but we expired it: a conflict for a human, not silence.
        const { rows } = await db.pool.query<{ dead: boolean }>(
          `SELECT o.dead_at IS NOT NULL AS dead FROM outbox o JOIN webhook_events w ON w.id = o.aggregate_id
            WHERE w.stripe_event_id = $1`,
          [ev.id],
        );
        expect(rows[0]?.dead).toBe(true);
      }
    }
  });

  it('a case Stripe moved the deadline for is judged by the new deadline', async () => {
    const { id } = await disputeViaWebhook(db.pool, { dueBy: PAST() });
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await setActor(c, { type: 'system', id: 'test' });
      await c.query(
        "UPDATE disputes SET evidence_due_by = now() + interval '1 day' WHERE id = $1",
        [id],
      );
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    expect((await sweepOnce({ pool: db.pool })).expired).not.toContain(id);
  });

  it('runSweeper clears a backlog bigger than one batch in a single run, and purges expired sessions', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) ids.push((await disputeViaWebhook(db.pool, { dueBy: PAST() })).id);
    const { upsertAdmin, createSession } = await import('../../src/auth/sessions.js');
    const userId = await upsertAdmin(db.pool, 'sweeper-session-user', 'a long enough password');
    await createSession(db.pool, userId);
    await db.pool.query(
      "UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE user_id = $1",
      [userId],
    );
    const { runSweeper } = await import('../../src/sweeper/sweeper.js');
    const stop = new AbortController();
    const run = runSweeper({
      pool: db.pool,
      batchSize: 5,
      signal: stop.signal,
      intervalMs: 60_000,
    });
    for (let i = 0; i < 100; i++) {
      const left = await count(db.pool, "disputes WHERE id = ANY($1) AND status <> 'expired'", [
        ids,
      ]);
      if (left === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await count(db.pool, "disputes WHERE id = ANY($1) AND status <> 'expired'", [ids])).toBe(
      0,
    );
    for (
      let i = 0;
      i < 50 && (await count(db.pool, 'sessions WHERE user_id = $1', [userId])) > 0;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await count(db.pool, 'sessions WHERE user_id = $1', [userId])).toBe(0);
    stop.abort();
    await run;
  });
});
