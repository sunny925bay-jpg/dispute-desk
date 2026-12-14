import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { verifyStripeSignature } from '../stripe/signature.js';
import { StripeEventSchema } from '../stripe/events.js';
import { recordStripeEvent } from '../webhooks/intake.js';
import { sendError } from './errors.js';

/**
 * Postgres jsonb cannot store U+0000. A signed payload containing it would fail with a 500 on
 * every Stripe retry, forever. Replace it with U+FFFD in stored strings and keys (the signature
 * was already verified over the untouched raw bytes).
 */
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string')
    return value.includes('\u0000') ? value.replaceAll('\u0000', '\uFFFD') : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [stripNul(k) as string, stripNul(v)]),
    );
  }
  return value;
}

export interface WebhookRouteOptions {
  pool: pg.Pool;
  webhookSecret: string;
  toleranceSec?: number;
}

/**
 * POST /webhooks/stripe
 *
 * 1. Verify the Stripe-Signature header against the RAW body bytes (this plugin registers a
 *    buffer parser so Fastify never re-serializes the JSON before we hash it).
 * 2. Parse and validate the event envelope; reject live-mode events (test mode only).
 * 3. Record it exactly once (webhook_events + outbox in one transaction).
 * 4. Return 200 for new AND duplicate events, so Stripe stops retrying a replay.
 */
export async function webhookRoutes(
  app: FastifyInstance,
  opts: WebhookRouteOptions,
): Promise<void> {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1_048_576 }, (_req, body, done) => {
    done(null, body);
  });

  app.post('/webhooks/stripe', async (req, reply) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw))
      return sendError(reply, 400, 'bad_request', 'expected a raw request body');

    const header = req.headers['stripe-signature'];
    const sig = verifyStripeSignature(
      raw,
      Array.isArray(header) ? header[0] : header,
      opts.webhookSecret,
      {
        ...(opts.toleranceSec === undefined ? {} : { toleranceSec: opts.toleranceSec }),
      },
    );
    if (!sig.ok) {
      req.log.warn({ reason: sig.reason }, 'stripe signature rejected');
      return sendError(
        reply,
        400,
        'invalid_signature',
        `signature verification failed: ${sig.reason}`,
      );
    }

    let json: unknown;
    try {
      json = stripNul(JSON.parse(raw.toString('utf8')));
    } catch {
      return sendError(reply, 400, 'invalid_json', 'body is not valid JSON');
    }
    const parsed = StripeEventSchema.safeParse(json);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'invalid_event',
        'body is not a Stripe event',
        parsed.error.issues,
      );
    }
    if (parsed.data.livemode) {
      return sendError(
        reply,
        400,
        'live_mode_rejected',
        'live-mode events are rejected: this service is test mode only',
      );
    }

    const result = await recordStripeEvent(opts.pool, parsed.data, json);
    req.log.info(
      { stripeEventId: parsed.data.id, type: parsed.data.type, ...result },
      'stripe event received',
    );
    return reply.code(200).send({ received: true, duplicate: result.duplicate });
  });
  return Promise.resolve();
}
