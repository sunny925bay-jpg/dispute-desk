import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { TEST_SECRET, count, testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { ADMIN, as, signIn } from '../support/session.js';

const db = useTestDatabase();

describe('admin auth', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp(db.pool);
  });
  afterAll(async () => {
    await app.close();
  });

  const login = (username: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });

  it('rejects API calls without a session (401, consistent error shape)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/disputes' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: {
        code: 'unauthenticated',
        message: 'sign in first',
        requestId: res.headers['x-request-id'],
      },
    });
  });

  it('stores only an argon2id hash of the password', async () => {
    await signIn(app, db.pool);
    const { rows } = await db.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM admin_users WHERE username = $1',
      [ADMIN.username],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$/);
    expect(rows[0]?.password_hash).not.toContain(ADMIN.password);
  });

  it('wrong password and unknown user get the same 401', async () => {
    await signIn(app, db.pool);
    const a = await login(ADMIN.username, 'wrong password!!');
    const b = await login('nobody-here', 'whatever password');
    expect([a.statusCode, b.statusCode]).toEqual([401, 401]);
    expect(a.json<{ error: { code: string } }>().error.code).toBe('invalid_credentials');
    expect(b.json<{ error: { message: string } }>().error.message).toBe(
      a.json<{ error: { message: string } }>().error.message,
    );
  });

  it('sets an httpOnly, SameSite session cookie and returns a CSRF token (not the session token)', async () => {
    await signIn(app, db.pool);
    const res = await login(ADMIN.username, ADMIN.password);
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(
      /^dd_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/,
    );
    const token = /dd_session=([^;]+)/.exec(cookie)?.[1] ?? '';
    const body = res.json<{ csrfToken: string; username: string }>();
    expect(body.username).toBe(ADMIN.username);
    expect(body.csrfToken).toHaveLength(43);
    expect(res.body).not.toContain(token);
  });

  it('stores only a hash of the session token', async () => {
    const s = await signIn(app, db.pool);
    const token = s.cookie.split('=')[1] ?? '';
    expect(await count(db.pool, 'sessions WHERE token_hash = $1', [Buffer.from(token)])).toBe(0);
    expect(
      await count(db.pool, "sessions WHERE token_hash = sha256(convert_to($1, 'UTF8'))", [token]),
    ).toBe(1);
  });

  it('requires the CSRF header on writes, and it must match the session', async () => {
    const s = await signIn(app, db.pool);
    const url = '/api/disputes/1/notes';
    const noHeader = await app.inject({
      method: 'POST',
      url,
      headers: { cookie: s.cookie },
      payload: { body: 'x' },
    });
    const wrong = await app.inject({
      method: 'POST',
      url,
      headers: { cookie: s.cookie, 'x-csrf-token': 'A'.repeat(43) },
      payload: { body: 'x' },
    });
    expect(noHeader.statusCode).toBe(403);
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
    // With the right token the request gets past auth (here: 404, there is no dispute 1).
    expect((await as(app, s)('POST', url, { body: 'x' })).statusCode).toBe(404);
  });

  it('GET /api/auth/session returns the CSRF token for a page reload', async () => {
    const s = await signIn(app, db.pool);
    const res = await as(app, s)('GET', '/api/auth/session');
    expect(res.json<{ csrfToken: string }>().csrfToken).toBe(s.csrfToken);
  });

  it('logout ends the session server-side and clears the cookie', async () => {
    const s = await signIn(app, db.pool);
    const res = await as(app, s)('POST', '/api/auth/logout');
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['set-cookie'])).toMatch(/dd_session=; .*Max-Age=0/);
    expect((await as(app, s)('GET', '/api/auth/session')).statusCode).toBe(401);
  });

  it('an expired session is rejected', async () => {
    const s = await signIn(app, db.pool);
    await db.pool.query(
      "UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second'",
    );
    expect((await as(app, s)('GET', '/api/auth/session')).statusCode).toBe(401);
  });

  it('changing the admin password signs out existing sessions', async () => {
    const s = await signIn(app, db.pool);
    await signIn(app, db.pool, { username: ADMIN.username, password: 'a brand new passphrase' });
    expect((await as(app, s)('GET', '/api/auth/session')).statusCode).toBe(401);
    await signIn(app, db.pool); // restore
  });

  it('slows brute force: after 10 failures even the right password gets 429', async () => {
    await signIn(app, db.pool, { username: 'victim', password: 'victim password 123' });
    for (let i = 0; i < 10; i++)
      expect((await login('victim', `guess ${i} wrong`)).statusCode).toBe(401);
    const res = await login('victim', 'victim password 123');
    expect(res.statusCode).toBe(429);
  });

  it('the brake also holds against a concurrent burst (attempts are reserved before checking)', async () => {
    await signIn(app, db.pool, { username: 'burst-victim', password: 'burst victim password 1' });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => login('burst-victim', `concurrent guess ${i}`)),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(10);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(20);
  });

  it('keys the brake on the real client IP only when proxy hops are configured', async () => {
    const proxied = await buildApp({
      pool: db.pool,
      webhookSecret: TEST_SECRET,
      trustProxyHops: 1,
    });
    try {
      await signIn(proxied, db.pool, { username: 'proxied', password: 'proxied password 12' });
      const attempt = (ip: string, password: string) =>
        proxied.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'x-forwarded-for': ip },
          payload: { username: 'proxied', password },
        });
      for (let i = 0; i < 10; i++) await attempt('203.0.113.9', `wrong ${i} attempt`);
      expect((await attempt('203.0.113.9', 'proxied password 12')).statusCode).toBe(429);
      // A different real client is not locked out by the attacker.
      expect((await attempt('198.51.100.7', 'proxied password 12')).statusCode).toBe(200);
    } finally {
      await proxied.close();
    }
  });

  it('validates the login body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('validation_failed');
  });

  it('marks the cookie Secure when configured (production / cross-site)', async () => {
    const secureApp = await buildApp({
      pool: db.pool,
      webhookSecret: TEST_SECRET,
      cookie: { secure: true, sameSite: 'None' },
    });
    try {
      await signIn(secureApp, db.pool);
      const res = await secureApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: ADMIN,
      });
      expect(String(res.headers['set-cookie'])).toMatch(/SameSite=None; Max-Age=43200; Secure$/);
    } finally {
      await secureApp.close();
    }
  });
});
