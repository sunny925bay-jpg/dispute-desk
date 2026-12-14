import { ZodError } from 'zod';
import {
  PermanentProcessingError,
  processStripeDisputeEvent,
} from '../disputes/process-stripe-event.js';
import type { FeeDefaults } from '../ledger/fees.js';
import { MoneyError } from '../money.js';
import type { OutboxHandler, WorkerLogger } from '../outbox/worker.js';
import { StripeEventSchema } from '../stripe/events.js';

/** Outbox handler for `stripe_event` rows: load the stored event and apply it. */
export function stripeEventHandler(deps: {
  feeDefaults: FeeDefaults;
  log?: WorkerLogger;
}): OutboxHandler {
  return async (client, row) => {
    if (row.aggregate !== 'stripe_event') {
      throw new PermanentProcessingError(`unknown outbox aggregate ${row.aggregate}`);
    }
    const { rows } = await client.query<{ payload: unknown }>(
      'SELECT payload FROM webhook_events WHERE id = $1',
      [row.aggregateId],
    );
    if (!rows[0]) throw new PermanentProcessingError(`webhook event ${row.aggregateId} not found`);
    const event = StripeEventSchema.parse(rows[0].payload);
    const outcome = await processStripeDisputeEvent(client, event, deps);
    deps.log?.info(
      { stripeEventId: event.id, type: event.type, outcome },
      'stripe event processed',
    );
  };
}

/**
 * Errors that retrying cannot fix: malformed payloads, conflicts that need a human, unsupported
 * currencies. Everything else (database hiccups, a missing fee default that an operator can
 * add) is retried with backoff until OUTBOX_MAX_ATTEMPTS.
 */
export function isPermanentError(err: unknown): boolean {
  return (
    err instanceof PermanentProcessingError || err instanceof ZodError || err instanceof MoneyError
  );
}
