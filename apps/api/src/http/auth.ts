import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  SESSION_TTL_MS,
  createSession,
  deleteSession,
  findSession,
  findUserForLogin,
  type SessionUser,
} from '../auth/sessions.js';
import { verifyPassword } from '../auth/passwords.js';
import { parseCookies, serializeCookie, type CookieOptions } from './cookies.js';
import { HttpError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
    sessionToken: string | null;
  }
}

export const SESSION_COOKIE = 'dd_session';
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AuthOptions {
  pool: pg.Pool;
  cookie: Omit<CookieOptions, 'maxAgeSec'>;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Load the session for every request in this (encapsulated) scope. `requireAuth` then rejects
 * anonymous requests with 401, and mutating requests whose X-CSRF-Token header does not match
 * the session's token with 403. The session cookie is httpOnly, so script cannot read it; the
 * CSRF token is only ever delivered in a JSON response body, which other origins cannot read.
 */
export function registerAuth(app: FastifyInstance, opts: AuthOptions): void {
  app.decorateRequest('user', null);
  app.decorateRequest('sessionToken', null);
  app.addHook('onRequest', async (req) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return;
    const user = await findSession(opts.pool, token);
    if (user) {
      req.user = user;
      req.sessionToken = token;
    }
  });
}

export function requireAuth(req: FastifyRequest): SessionUser {
  const user = req.user;
  if (!user) throw new HttpError(401, 'unauthenticated', 'sign in first');
  if (MUTATING.has(req.method)) {
    const header = req.headers['x-csrf-token'];
    const sent = Array.isArray(header) ? header[0] : header;
    if (!sent || !safeEqual(sent, user.csrfToken)) {
      throw new HttpError(403, 'csrf_failed', 'missing or invalid X-CSRF-Token header');
    }
  }
  return user;
}

/**
 * In-memory brute-force brake: per instance, per client IP + username, sliding 15 minutes.
 * An attempt is *reserved* before the (slow) password check, so a burst of concurrent requests
 * cannot all slip past the limit while their checks are still running.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly inFlight = new Map<string, number>();
  constructor(
    private readonly max = 10,
    private readonly windowMs = 15 * 60 * 1000,
  ) {}
  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length > 0) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }
  /** Reserve an attempt; false means "blocked". Always pair with succeed() or fail(). */
  tryAcquire(key: string): boolean {
    const now = Date.now();
    if (this.failures.size > 10_000) for (const k of [...this.failures.keys()]) this.recent(k, now);
    const used = this.recent(key, now).length + (this.inFlight.get(key) ?? 0);
    if (used >= this.max) return false;
    this.inFlight.set(key, (this.inFlight.get(key) ?? 0) + 1);
    return true;
  }
  private release(key: string): void {
    const n = (this.inFlight.get(key) ?? 1) - 1;
    if (n > 0) this.inFlight.set(key, n);
    else this.inFlight.delete(key);
  }
  fail(key: string): void {
    this.release(key);
    const list = this.recent(key, Date.now());
    list.push(Date.now());
    this.failures.set(key, list);
  }
  succeed(key: string): void {
    this.release(key);
    this.failures.delete(key);
  }
}

const LoginBody = z.strictObject({
  username: z.string().trim().toLowerCase().min(1).max(64),
  password: z.string().min(1).max(1024),
});

export function authRoutes(app: FastifyInstance, opts: AuthOptions): void {
  const limiter = new LoginLimiter();
  const cookie = (value: string, maxAgeMs: number) =>
    serializeCookie(SESSION_COOKIE, value, { ...opts.cookie, maxAgeSec: maxAgeMs / 1000 });

  app.post('/api/auth/login', async (req, reply) => {
    const body = LoginBody.parse(req.body);
    const key = `${req.ip}|${body.username}`;
    if (!limiter.tryAcquire(key)) {
      throw new HttpError(429, 'too_many_attempts', 'too many failed sign-ins; try later');
    }
    let user: Awaited<ReturnType<typeof findUserForLogin>>;
    let ok = false;
    try {
      user = await findUserForLogin(opts.pool, body.username);
      ok = await verifyPassword(user?.passwordHash, body.password);
    } finally {
      if (ok) limiter.succeed(key);
      else limiter.fail(key);
    }
    if (!ok || !user) throw new HttpError(401, 'invalid_credentials', 'wrong username or password');
    // A fresh session on every sign-in (no session fixation); any old cookie is replaced.
    if (req.sessionToken) await deleteSession(opts.pool, req.sessionToken);
    const s = await createSession(opts.pool, user.id);
    void reply.header('set-cookie', cookie(s.token, SESSION_TTL_MS));
    return {
      username: body.username,
      csrfToken: s.csrfToken,
      expiresAt: s.expiresAt.toISOString(),
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    requireAuth(req);
    if (req.sessionToken) await deleteSession(opts.pool, req.sessionToken);
    void reply.header('set-cookie', cookie('', 0));
    return reply.code(204).send();
  });

  app.get('/api/auth/session', (req) => {
    const user = requireAuth(req);
    return {
      username: user.username,
      csrfToken: user.csrfToken,
      expiresAt: user.expiresAt.toISOString(),
    };
  });
}
