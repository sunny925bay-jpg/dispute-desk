import { describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/db/pg.js';
import { transitionDispute } from '../../src/disputes/lifecycle.js';
import { StripeEventSchema } from '../../src/stripe/events.js';
import { disputeEvent, newStripeIds, type DisputeEventOptions } from '../../src/stripe/fixtures.js';
import { recordStripeEvent } from '../../src/webhooks/intake.js';
import { count, drainOutbox } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { disputeBalances } from '../support/fixtures.js';

const db = useTestDatabase();

/** Ingest events (in the given order) through the real intake path, then run the worker. */
async function deliver(
  events: ReturnType<typeof disputeEvent>[],
  worker: Parameters<typeof drainOutbox>[1] = {},
): Promise<void> {
  for (const e of events) await recordStripeEvent(db.pool, StripeEventSchema.parse(e), e);
  await drainOutbox(db.pool, worker);
}

/** A Stripe dispute's lifecycle as a set of events sharing ids. */
function lifecycle(o: DisputeEventOptions = {}) {
  const ids = newStripeIds();
  const base = { disputeId: ids.disputeId, chargeId: ids.chargeId, amount: 10_000, ...o };
  return {
    ids,
    created: (x: DisputeEventOptions = {}) =>
      disputeEvent({ ...base, type: 'charge.dispute.created', ...x }),
    updated: (x: DisputeEventOptions = {}) =>
      disputeEvent({ ...base, type: 'charge.dispute.updated', ...x }),
    closed: (x: DisputeEventOptions = {}) =>
      disputeEvent({ ...base, type: 'charge.dispute.closed', ...x }),
  };
}

async function caseFor(stripeDisputeId: string) {
  const { rows } = await db.pool.query<{
    id: number;
    status: string;
    evidence_due_by: Date | null;
  }>('SELECT id, status, evidence_due_by FROM disputes WHERE stripe_dispute_id = $1', [
    stripeDisputeId,
  ]);
  return rows[0];
}

async function timeline(disputeId: number): Promise<string[]> {
  const { rows } = await db.pool.query<{
    type: string;
    to_status: string | null;
    actor_type: string;
  }>('SELECT type, to_status, actor_type FROM dispute_events WHERE dispute_id = $1 ORDER BY id', [
    disputeId,
  ]);
  return rows.map((r) => `${r.type}:${r.to_status ?? ''}:${r.actor_type}`);
}

async function entries(disputeId: number): Promise<{ kind: string; description: string }[]> {
  const { rows } = await db.pool.query<{ kind: string; description: string }>(
    'SELECT kind, description FROM journal_entries WHERE dispute_id = $1 ORDER BY id',
    [disputeId],
  );
  return rows;
}

async function deadLetter(stripeEventId: string) {
  const { rows } = await db.pool.query<{
    dead_at: Date | null;
    last_error: string | null;
    attempts: number;
  }>(
    `SELECT o.dead_at, o.last_error, o.attempts FROM outbox o
       JOIN webhook_events w ON w.id = o.aggregate_id WHERE w.stripe_event_id = $1`,
    [stripeEventId],
  );
  return rows[0];
}

describe('processing Stripe dispute events', () => {
  it('created -> under_review -> won: full lifecycle with correct money', async () => {
    const l = lifecycle();
    await deliver([
      l.created(),
      l.updated({ status: 'under_review', submissionCount: 1, counteredFee: 1_500 }),
      l.closed({ status: 'won', submissionCount: 1 }),
    ]);
    const c = await caseFor(l.ids.disputeId);
    expect(c?.status).toBe('won');
    expect(await timeline(c?.id ?? -1)).toEqual([
      'created:opened:stripe_webhook',
      'status_changed:evidence_due:stripe_webhook',
      'status_changed:submitted:stripe_webhook',
      'status_changed:won:stripe_webhook',
    ]);
    // Received fee stays expensed; countered fee returned; held funds released.
    expect(await disputeBalances(db.pool, c?.id ?? -1)).toEqual({
      disputed_funds_held: 0,
      dispute_fees: 1_500,
      dispute_losses: 0,
      merchant_balance: -1_500,
    });
    const e = await entries(c?.id ?? -1);
    expect(e.map((x) => x.kind)).toEqual(['dispute_opened', 'evidence_submitted', 'dispute_won']);
    expect(e[0]?.description).toContain('received fee source: stripe_payload');
    expect(e[1]?.description).toContain('countered fee source: stripe_payload');
  });

  it('out-of-order delivery converges to the same state and the same money', async () => {
    const inOrder = lifecycle();
    const shuffled = lifecycle();
    const evs = (l: ReturnType<typeof lifecycle>) => [
      l.created(),
      l.updated({ status: 'under_review', submissionCount: 1 }),
      l.closed({ status: 'lost', submissionCount: 1 }),
    ];
    await deliver(evs(inOrder));
    const [c1, u1, x1] = evs(shuffled);
    if (!c1 || !u1 || !x1) throw new Error('fixture');
    await deliver([x1, c1, u1]); // closed arrives first
    const a = await caseFor(inOrder.ids.disputeId);
    const b = await caseFor(shuffled.ids.disputeId);
    expect(a?.status).toBe('lost');
    expect(b?.status).toBe('lost');
    expect(await disputeBalances(db.pool, b?.id ?? -1)).toEqual(
      await disputeBalances(db.pool, a?.id ?? -1),
    );
    expect((await entries(b?.id ?? -1)).map((e) => e.kind)).toEqual([
      'dispute_opened',
      'evidence_submitted',
      'funds_written_off',
    ]);
  });

  it('replaying every event again changes nothing', async () => {
    // Fixed timestamps: the fixture otherwise derives created/due_by from the current second,
    // which would make a "replay" a genuinely newer event with a different deadline.
    const t = Math.floor(Date.now() / 1000);
    const l = lifecycle({ createdSec: t, dueBy: t + 7 * 86_400 });
    const evs = [l.created(), l.closed({ status: 'won', submissionCount: 1 })];
    await deliver(evs);
    const c = await caseFor(l.ids.disputeId);
    const before = [await timeline(c?.id ?? -1), await disputeBalances(db.pool, c?.id ?? -1)];
    // Same Stripe event ids: rejected at intake. Fresh ids, same content (Stripe re-sending
    // a state we already have): processed, but plan to an empty/stale result.
    await deliver(evs);
    await deliver([l.created(), l.closed({ status: 'won', submissionCount: 1 })]);
    expect([await timeline(c?.id ?? -1), await disputeBalances(db.pool, c?.id ?? -1)]).toEqual(
      before,
    );
  });

  it('Stripe lost with no evidence -> expired, written off, no countered fee (ADR-003)', async () => {
    const l = lifecycle();
    await deliver([l.created(), l.closed({ status: 'lost', submissionCount: 0 })]);
    const c = await caseFor(l.ids.disputeId);
    expect(c?.status).toBe('expired');
    expect(await disputeBalances(db.pool, c?.id ?? -1)).toEqual({
      disputed_funds_held: 0,
      dispute_fees: 1_500,
      dispute_losses: 10_000,
      merchant_balance: -11_500,
    });
  });

  it('ADR-003 race: the case was expired first (as the sweeper does); a late Stripe lost writes off nothing more', async () => {
    const l = lifecycle();
    await deliver([l.created()]);
    const c = await caseFor(l.ids.disputeId);
    await withTransaction(db.pool, (tx) =>
      transitionDispute(
        tx,
        c?.id ?? -1,
        { to: 'expired' },
        { type: 'sweeper', id: 'test-sweeper' },
      ),
    );
    const settled = await disputeBalances(db.pool, c?.id ?? -1);
    await deliver([l.closed({ status: 'lost', submissionCount: 0 })]);
    expect((await caseFor(l.ids.disputeId))?.status).toBe('expired');
    expect(await disputeBalances(db.pool, c?.id ?? -1)).toEqual(settled);
    expect(
      await count(db.pool, "journal_entries WHERE dispute_id = $1 AND kind = 'funds_written_off'", [
        c?.id,
      ]),
    ).toBe(1);
  });

  it('Stripe won with no evidence submitted walks through submitted but posts no countered fee', async () => {
    const l = lifecycle();
    await deliver([l.created(), l.closed({ status: 'won', submissionCount: 0 })]);
    const c = await caseFor(l.ids.disputeId);
    expect(c?.status).toBe('won');
    expect((await entries(c?.id ?? -1)).map((e) => e.kind)).toEqual([
      'dispute_opened',
      'dispute_won',
    ]);
    expect((await disputeBalances(db.pool, c?.id ?? -1)).dispute_fees).toBe(1_500);
  });

  it('an outcome conflict (Stripe won after we recorded lost) leaves the case untouched and dead-letters the event', async () => {
    const l = lifecycle();
    await deliver([l.created(), l.closed({ status: 'lost', submissionCount: 1 })]);
    const c = await caseFor(l.ids.disputeId);
    const before = await disputeBalances(db.pool, c?.id ?? -1);
    const appeal = l.closed({ status: 'won', submissionCount: 1 });
    await deliver([appeal]);
    expect((await caseFor(l.ids.disputeId))?.status).toBe('lost');
    expect(await disputeBalances(db.pool, c?.id ?? -1)).toEqual(before);
    const dl = await deadLetter(appeal.id);
    expect(dl?.dead_at).not.toBeNull();
    expect(dl?.attempts).toBe(1);
    expect(dl?.last_error).toMatch(/outcome_conflict/);
  });

  it.each(['prevented', 'appeal_needs_response'])(
    'unsupported status %s dead-letters for a human',
    async (status) => {
      const l = lifecycle();
      const ev = l.updated({ status });
      await deliver([l.created(), ev]);
      expect((await caseFor(l.ids.disputeId))?.status).toBe('evidence_due');
      expect((await deadLetter(ev.id))?.last_error).toMatch(/unsupported_stripe_status/);
    },
  );

  it('inquiries (warning_*) create no case (ADR-004)', async () => {
    const l = lifecycle();
    const ev = l.created({ status: 'warning_needs_response' });
    await deliver([ev]);
    expect(await caseFor(l.ids.disputeId)).toBeUndefined();
    expect(
      await count(
        db.pool,
        'outbox o JOIN webhook_events w ON w.id = o.aggregate_id WHERE w.stripe_event_id = $1 AND o.processed_at IS NOT NULL',
        [ev.id],
      ),
    ).toBe(1);
  });

  it('a needs_response without a usable deadline (due_by = 0) stays opened', async () => {
    const l = lifecycle();
    await deliver([l.created({ dueBy: 0 })]);
    const c = await caseFor(l.ids.disputeId);
    expect(c?.status).toBe('opened');
    expect(c?.evidence_due_by).toBeNull();
  });

  it('a deadline extension from Stripe updates evidence_due_by and is audited', async () => {
    const l = lifecycle();
    const due1 = Math.floor(Date.now() / 1000) + 86_400;
    const due2 = due1 + 3 * 86_400;
    await deliver([l.created({ dueBy: due1 }), l.updated({ dueBy: due2 })]);
    const c = await caseFor(l.ids.disputeId);
    expect(c?.evidence_due_by?.getTime()).toBe(due2 * 1000);
    expect(await timeline(c?.id ?? -1)).toContain('details_changed::stripe_webhook');
  });

  it('a zero-decimal currency (JPY) uses its own configured default fee', async () => {
    const l = lifecycle({ currency: 'jpy', amount: 5_000, receivedFee: null });
    await deliver([l.created()]);
    const c = await caseFor(l.ids.disputeId);
    expect(await disputeBalances(db.pool, c?.id ?? -1)).toMatchObject({
      disputed_funds_held: 5_000,
      dispute_fees: 2_000,
    });
  });

  it('an unsupported currency is dead-lettered immediately, never misread', async () => {
    const l = lifecycle({ currency: 'huf' });
    const ev = l.created();
    await deliver([ev]);
    expect(await caseFor(l.ids.disputeId)).toBeUndefined();
    const dl = await deadLetter(ev.id);
    expect(dl?.dead_at).not.toBeNull();
    expect(dl?.last_error).toMatch(/HUF is not supported/);
  });

  it('a currency with no payload fee and no configured default is retried, not posted with a zero fee', async () => {
    const l = lifecycle({ currency: 'gbp', receivedFee: null });
    const ev = l.created();
    await deliver([ev], { backoffMs: () => 60_000 }); // a real backoff: one attempt, then wait
    expect(await caseFor(l.ids.disputeId)).toBeUndefined();
    const dl = await deadLetter(ev.id);
    expect(dl?.dead_at).toBeNull(); // retryable: an operator can add the default
    expect(dl?.attempts).toBe(1);
    expect(dl?.last_error).toMatch(/MissingFeeDefaultError/);
  });

  it('two events for the same new dispute processed by concurrent workers create it once', async () => {
    const l = lifecycle();
    const evs = [l.created(), l.updated({ status: 'under_review', submissionCount: 1 })];
    for (const e of evs) await recordStripeEvent(db.pool, StripeEventSchema.parse(e), e);
    await Promise.all([drainOutbox(db.pool), drainOutbox(db.pool), drainOutbox(db.pool)]);
    expect(await count(db.pool, 'disputes WHERE stripe_dispute_id = $1', [l.ids.disputeId])).toBe(
      1,
    );
    expect((await caseFor(l.ids.disputeId))?.status).toBe('submitted');
    // The advisory lock serialized them: neither event needed a retry (without the lock, the
    // second insert hits the unique stripe_dispute_id and is retried; review finding 3.3).
    expect(
      await count(
        db.pool,
        `outbox o JOIN webhook_events w ON w.id = o.aggregate_id
          WHERE w.stripe_object_id = $1 AND (o.attempts <> 1 OR o.last_error IS NOT NULL)`,
        [l.ids.disputeId],
      ),
    ).toBe(0);
  });

  it('an older event processed late cannot move the deadline back (review finding 3.1)', async () => {
    const l = lifecycle();
    const now = Math.floor(Date.now() / 1000);
    const d1 = now + 86_400;
    const d2 = d1 + 9 * 86_400; // Stripe extended the deadline
    await deliver([
      l.created({ createdSec: now - 100, dueBy: d1 }),
      l.updated({ createdSec: now - 10, dueBy: d2 }),
      l.updated({ createdSec: now - 50, dueBy: d1 }), // older event, arriving last
    ]);
    expect((await caseFor(l.ids.disputeId))?.evidence_due_by?.getTime()).toBe(d2 * 1000);
  });

  it('two events with the same timestamp: the later deadline wins', async () => {
    const l = lifecycle();
    const now = Math.floor(Date.now() / 1000);
    const d1 = now + 86_400;
    const d2 = d1 + 86_400;
    await deliver([
      l.created({ createdSec: now, dueBy: d1 }),
      l.updated({ createdSec: now, dueBy: d2 }),
    ]);
    await deliver([l.updated({ createdSec: now, dueBy: d1 })]);
    expect((await caseFor(l.ids.disputeId))?.evidence_due_by?.getTime()).toBe(d2 * 1000);
  });
});
