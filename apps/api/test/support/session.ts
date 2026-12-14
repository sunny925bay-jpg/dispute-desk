import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { upsertAdmin } from '../../src/auth/sessions.js';

export const ADMIN = { username: 'admin', password: 'correct horse battery staple' };

export interface Session {
  cookie: string;
  csrfToken: string;
}

/** Ensure the admin exists and sign in through the real endpoint. */
export async function signIn(app: FastifyInstance, pool: pg.Pool, who = ADMIN): Promise<Session> {
  await upsertAdmin(pool, who.username, who.password);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: who });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const cookie = raw?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return { cookie, csrfToken: res.json<{ csrfToken: string }>().csrfToken };
}

/** Make an authenticated request (with the CSRF header on writes). */
export function as(app: FastifyInstance, s: Session) {
  return (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const opts: InjectOptions = {
      method,
      url,
      headers: { cookie: s.cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': s.csrfToken }) },
    };
    if (payload !== undefined) opts.payload = payload as NonNullable<InjectOptions['payload']>;
    return app.inject(opts);
  };
}
