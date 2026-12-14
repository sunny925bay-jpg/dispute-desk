import type pg from 'pg';
import { StripeEventSchema } from '../../src/stripe/events.js';
import { disputeEvent, newStripeIds, type DisputeEventOptions } from '../../src/stripe/fixtures.js';
import { recordStripeEvent } from '../../src/webhooks/intake.js';
import { drainOutbox } from './app.js';

/** Ingest events through the real intake path, then run the worker until the outbox is empty. */
export async function deliver(
  pool: pg.Pool,
  events: ReturnType<typeof disputeEvent>[],
): Promise<void> {
  for (const e of events) await recordStripeEvent(pool, StripeEventSchema.parse(e), e);
  await drainOutbox(pool);
}

/** Create a dispute through the real webhook path and return its case id. */
export async function disputeViaWebhook(
  pool: pg.Pool,
  o: DisputeEventOptions & { then?: DisputeEventOptions[] } = {},
): Promise<{ id: number; stripeDisputeId: string }> {
  const ids = newStripeIds();
  const base = { disputeId: ids.disputeId, chargeId: ids.chargeId, ...o };
  const events = [disputeEvent({ ...base, type: 'charge.dispute.created' })];
  for (const next of o.then ?? [])
    events.push(disputeEvent({ ...base, type: 'charge.dispute.updated', ...next }));
  await deliver(pool, events);
  const { rows } = await pool.query<{ id: number }>(
    'SELECT id FROM disputes WHERE stripe_dispute_id = $1',
    [ids.disputeId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`dispute ${ids.disputeId} was not created`);
  return { id, stripeDisputeId: ids.disputeId };
}
