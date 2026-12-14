import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';

const REQUIRED = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  STRIPE_WEBHOOK_SECRET: 'whsec_test123',
};

describe('loadEnv', () => {
  it('applies defaults when only required values are set', () => {
    expect(loadEnv(REQUIRED)).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      HOST: '0.0.0.0',
      DATABASE_URL: REQUIRED.DATABASE_URL,
      DATABASE_POOL_MAX: 10,
      LOG_LEVEL: 'info',
      STRIPE_WEBHOOK_SECRET: 'whsec_test123',
      DISPUTE_FEE_DEFAULTS: {},
      WORKER_ENABLED: true,
      WORKER_POLL_MS: 1000,
      OUTBOX_MAX_ATTEMPTS: 8,
      RUN_MIGRATIONS: false,
      SWEEPER_ENABLED: true,
      SWEEPER_INTERVAL_MS: 60_000,
      COOKIE_SECURE: false,
      COOKIE_SAMESITE: 'Lax',
      TRUST_PROXY_HOPS: 0,
      SHUTDOWN_DRAIN_MS: 0,
    });
  });

  it('defaults the cookie to Secure in production and refuses SameSite=None without Secure', () => {
    expect(loadEnv({ ...REQUIRED, NODE_ENV: 'production' }).COOKIE_SECURE).toBe(true);
    expect(() => loadEnv({ ...REQUIRED, COOKIE_SAMESITE: 'None', COOKIE_SECURE: 'false' })).toThrow(
      /requires COOKIE_SECURE/,
    );
    expect(
      loadEnv({ ...REQUIRED, COOKIE_SAMESITE: 'None', COOKIE_SECURE: 'true' }).COOKIE_SAMESITE,
    ).toBe('None');
  });

  it('coerces PORT from a string', () => {
    expect(loadEnv({ ...REQUIRED, PORT: '8080' }).PORT).toBe(8080);
  });

  it('fails fast with a readable message when DATABASE_URL is missing', () => {
    expect(() => loadEnv({ STRIPE_WEBHOOK_SECRET: 'whsec_x' })).toThrow(/DATABASE_URL/);
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadEnv({ ...REQUIRED, PORT: '70000' })).toThrow(/PORT/);
  });

  it('requires a webhook signing secret that looks like one', () => {
    expect(() => loadEnv({ DATABASE_URL: REQUIRED.DATABASE_URL })).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => loadEnv({ ...REQUIRED, STRIPE_WEBHOOK_SECRET: 'sk_test_oops' })).toThrow(/whsec_/);
  });

  it('refuses to start with a live Stripe key (test mode only)', () => {
    expect(() => loadEnv({ ...REQUIRED, STRIPE_API_KEY: 'sk_live_abc' })).toThrow(/TEST keys/);
    expect(loadEnv({ ...REQUIRED, STRIPE_API_KEY: 'sk_test_abc' }).STRIPE_API_KEY).toBe(
      'sk_test_abc',
    );
  });

  it('parses fee defaults and rejects bad ones at startup', () => {
    expect(
      loadEnv({ ...REQUIRED, DISPUTE_FEE_DEFAULTS: '{"USD":{"received":1,"countered":2}}' })
        .DISPUTE_FEE_DEFAULTS,
    ).toEqual({ USD: { received: 1, countered: 2 } });
    expect(() => loadEnv({ ...REQUIRED, DISPUTE_FEE_DEFAULTS: '{"USD":{}}' })).toThrow(
      /DISPUTE_FEE_DEFAULTS/,
    );
  });

  it('parses boolean flags strictly', () => {
    expect(loadEnv({ ...REQUIRED, WORKER_ENABLED: '0' }).WORKER_ENABLED).toBe(false);
    expect(() => loadEnv({ ...REQUIRED, WORKER_ENABLED: 'yes' })).toThrow(/WORKER_ENABLED/);
  });
});
