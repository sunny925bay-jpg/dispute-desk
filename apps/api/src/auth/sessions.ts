import { createHash, randomBytes } from 'node:crypto';
import type { Queryable } from '../db/pg.js';
import { hashPassword } from './passwords.js';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface SessionUser {
  userId: number;
  username: string;
  csrfToken: string;
  expiresAt: Date;
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Create a session. Returns the raw token (for the cookie) and the CSRF token. */
export async function createSession(
  db: Queryable,
  userId: number,
  ttlMs = SESSION_TTL_MS,
): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs);
  await db.query(
    'INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES ($1, $2, $3, $4)',
    [hashToken(token), userId, csrfToken, expiresAt],
  );
  return { token, csrfToken, expiresAt };
}

export async function findSession(db: Queryable, token: string): Promise<SessionUser | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const { rows } = await db.query<SessionUser>(
    `SELECT u.id AS "userId", u.username, s.csrf_token AS "csrfToken", s.expires_at AS "expiresAt"
       FROM sessions s JOIN admin_users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0];
}

export async function deleteSession(db: Queryable, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

export async function purgeExpiredSessions(db: Queryable): Promise<number> {
  const res = await db.query('DELETE FROM sessions WHERE expires_at <= now()');
  return res.rowCount ?? 0;
}

export async function findUserForLogin(
  db: Queryable,
  username: string,
): Promise<{ id: number; passwordHash: string } | undefined> {
  const { rows } = await db.query<{ id: number; passwordHash: string }>(
    'SELECT id, password_hash AS "passwordHash" FROM admin_users WHERE username = $1',
    [username],
  );
  return rows[0];
}

/** Create or update the admin user (idempotent; used by the seed script). Ends their sessions on change. */
export async function upsertAdmin(
  db: Queryable,
  username: string,
  password: string,
): Promise<number> {
  const hash = await hashPassword(password);
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO admin_users (username, password_hash) VALUES ($1, $2)
     ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = now()
     RETURNING id`,
    [username, hash],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('upsertAdmin returned no id');
  await db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
  return id;
}
