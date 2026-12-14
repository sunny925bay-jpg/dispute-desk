import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe webhook signature verification, implemented from Stripe's documented scheme
 * (no SDK dependency):
 *
 *   Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>[,v1=...][,v0=...]
 *   signed payload  = `${t}.${raw request body}`
 *   key             = the endpoint's signing secret (whsec_...)
 *
 * The HMAC must be computed over the exact raw bytes received; re-serialized JSON would not
 * match. Several v1 signatures may be present (e.g. during secret rotation); any match is
 * accepted. The timestamp must be within `toleranceSec` of now (default 300 s, Stripe's
 * default) to limit replay of captured requests.
 *
 * Verified here against our own signer and hand-computed vectors; NOT yet verified against a
 * live `stripe listen` session (needs test keys). See PLAN.md 3.8.
 */

export type SignatureResult =
  | { ok: true; timestamp: number }
  | {
      ok: false;
      reason:
        | 'missing_header'
        | 'malformed_header'
        | 'timestamp_out_of_tolerance'
        | 'no_matching_signature';
    };

export interface VerifyOptions {
  toleranceSec?: number;
  /** Current time in ms; injectable for tests. */
  nowMs?: number;
}

function hmacHex(secret: string, timestamp: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(rawBody).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  opts: VerifyOptions = {},
): SignatureResult {
  if (!header) return { ok: false, reason: 'missing_header' };
  let timestamp: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') v1.push(value);
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || v1.length === 0) {
    return { ok: false, reason: 'malformed_header' };
  }
  const t = Number(timestamp);
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - t) > (opts.toleranceSec ?? 300)) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }
  const expected = hmacHex(secret, timestamp, rawBody);
  return v1.some((sig) => safeEqualHex(sig, expected))
    ? { ok: true, timestamp: t }
    : { ok: false, reason: 'no_matching_signature' };
}

/** Build a valid Stripe-Signature header (tests, the local simulator and the seed script). */
export function signStripePayload(
  rawBody: Buffer | string,
  secret: string,
  timestampSec: number,
): string {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return `t=${timestampSec},v1=${hmacHex(secret, String(timestampSec), body)}`;
}
