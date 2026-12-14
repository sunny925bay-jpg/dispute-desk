import type pg from 'pg';
import { withTransaction } from '../db/pg.js';
import { isDisputeEventType, type StripeEvent } from '../stripe/events.js';

export interface IntakeResult {
  /** true when this stripe_event_id was already recorded: nothing was written. */
  duplicate: boolean;
  /** true when an outbox row was written (dispute events only). */
  queued: boolean;
}

/**
 * Record a verified Stripe event exactly once. In ONE transaction:
 *   INSERT INTO webhook_events ... ON CONFLICT (stripe_event_id) DO NOTHING
 *   and, if that inserted a row and it is a dispute event, INSERT the outbox row.
 * Events we do not handle are stored (for audit) and marked processed immediately.
 */
export async function recordStripeEvent(
  pool: pg.Pool,
  event: StripeEvent,
  payload: unknown,
): Promise<IntakeResult> {
  return withTransaction(pool, async (client) => {
    const handled = isDisputeEventType(event.type);
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO webhook_events
         (stripe_event_id, type, livemode, api_version, stripe_created_at, payload, stripe_object_id, processed_at)
       VALUES ($1, $2, $3, $4, to_timestamp($5), $6, $8, CASE WHEN $7 THEN NULL ELSE now() END)
       ON CONFLICT (stripe_event_id) DO NOTHING
       RETURNING id`,
      [
        event.id,
        event.type,
        event.livemode,
        event.api_version ?? null,
        event.created,
        payload,
        handled,
        typeof event.data.object.id === 'string' ? event.data.object.id : null,
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) return { duplicate: true, queued: false };
    if (!handled) return { duplicate: false, queued: false };
    await client.query(
      `INSERT INTO outbox (aggregate, aggregate_id, payload) VALUES ('stripe_event', $1, $2)`,
      [id, { stripeEventId: event.id, type: event.type }],
    );
    return { duplicate: false, queued: true };
  });
}
