import { signStripePayload } from './signature.js';

export interface SendResult {
  status: number;
  body: unknown;
}

/**
 * POST a signed Stripe event to a running API, exactly as Stripe (or `stripe listen`) would.
 * Used by the local simulator, the seed script, the benchmarks and the concurrency tests.
 */
export async function sendSignedEvent(
  baseUrl: string,
  secret: string,
  event: unknown,
  opts: { timestampSec?: number; rawBody?: string } = {},
): Promise<SendResult> {
  const raw = opts.rawBody ?? JSON.stringify(event);
  const t = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  const res = await fetch(new URL('/webhooks/stripe', baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripePayload(raw, secret, t),
    },
    body: raw,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep text
  }
  return { status: res.status, body };
}
