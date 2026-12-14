import { describe, expect, it } from 'vitest';
import { signStripePayload, verifyStripeSignature } from '../../src/stripe/signature.js';

const SECRET = 'whsec_test_vector_secret';
const BODY = Buffer.from('{"id":"evt_test_vector","object":"event"}');
const T = 1_700_000_000;
const NOW = T * 1000;
// Computed independently with:
//   printf '%s' '1700000000.{"id":"evt_test_vector","object":"event"}' \
//     | openssl dgst -sha256 -hmac 'whsec_test_vector_secret'
const OPENSSL_V1 = '5bb0e5fa7bf8bda1aaeed3effe020f3f3379e7427bc9dbcebc54dfee54b96d16';

describe('Stripe webhook signature verification', () => {
  it('matches an HMAC computed independently by openssl', () => {
    expect(signStripePayload(BODY, SECRET, T)).toBe(`t=${T},v1=${OPENSSL_V1}`);
    expect(verifyStripeSignature(BODY, `t=${T},v1=${OPENSSL_V1}`, SECRET, { nowMs: NOW })).toEqual({
      ok: true,
      timestamp: T,
    });
  });

  it('accepts any matching v1 among several (secret rotation) and ignores v0/unknown parts', () => {
    const header = `t=${T},v0=deadbeef,v1=${'0'.repeat(64)},v1=${OPENSSL_V1},x=1`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowMs: NOW }).ok).toBe(true);
  });

  it('rejects a body changed by even one byte (raw bytes matter)', () => {
    const tampered = Buffer.from('{"id":"evt_test_vector", "object":"event"}');
    expect(
      verifyStripeSignature(tampered, `t=${T},v1=${OPENSSL_V1}`, SECRET, { nowMs: NOW }),
    ).toEqual({
      ok: false,
      reason: 'no_matching_signature',
    });
  });

  it('rejects the wrong secret', () => {
    expect(
      verifyStripeSignature(BODY, `t=${T},v1=${OPENSSL_V1}`, 'whsec_other', { nowMs: NOW }).ok,
    ).toBe(false);
  });

  it('rejects a changed timestamp (the timestamp is part of the signed payload)', () => {
    expect(
      verifyStripeSignature(BODY, `t=${T + 1},v1=${OPENSSL_V1}`, SECRET, { nowMs: NOW }).ok,
    ).toBe(false);
  });

  it.each([
    ['too old', NOW + 301_000],
    ['too far in the future', NOW - 301_000],
  ])('rejects a timestamp %s (replay window 300 s)', (_l, now) => {
    expect(verifyStripeSignature(BODY, `t=${T},v1=${OPENSSL_V1}`, SECRET, { nowMs: now })).toEqual({
      ok: false,
      reason: 'timestamp_out_of_tolerance',
    });
  });

  it('accepts a timestamp at the edge of the window', () => {
    expect(
      verifyStripeSignature(BODY, `t=${T},v1=${OPENSSL_V1}`, SECRET, { nowMs: NOW + 300_000 }).ok,
    ).toBe(true);
  });

  it.each([
    [undefined, 'missing_header'],
    ['', 'missing_header'],
    ['garbage', 'malformed_header'],
    [`v1=${OPENSSL_V1}`, 'malformed_header'],
    [`t=${T}`, 'malformed_header'],
    [`t=abc,v1=${OPENSSL_V1}`, 'malformed_header'],
    [`t=${T},v1=not-hex`, 'no_matching_signature'],
    [`t=${T},v1=${OPENSSL_V1.slice(0, 10)}`, 'no_matching_signature'],
  ])('rejects header %j as %s', (header, reason) => {
    expect(verifyStripeSignature(BODY, header, SECRET, { nowMs: NOW })).toEqual({
      ok: false,
      reason,
    });
  });
});
