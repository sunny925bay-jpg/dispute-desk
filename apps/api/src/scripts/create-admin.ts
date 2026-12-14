/**
 * Create or update the admin user (idempotent):
 *   ADMIN_USERNAME=admin ADMIN_PASSWORD='a long passphrase' npm run admin:create -w @dispute-desk/api
 * Changing the password signs out every existing session for that user.
 */
import { loadEnv } from '../config/env.js';
import { createPool } from '../db/pg.js';
import { upsertAdmin } from '../auth/sessions.js';

const username = (process.env.ADMIN_USERNAME ?? '').trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? '';
if (!/^[a-z0-9_.-]{3,64}$/.test(username) || password.length < 12) {
  console.error('Set ADMIN_USERNAME (3-64 of a-z 0-9 _ . -) and ADMIN_PASSWORD (12+ characters).');
  process.exit(1);
}
const env = loadEnv();
const pool = createPool(env.DATABASE_URL, 1);
try {
  const id = await upsertAdmin(pool, username, password);
  console.log(JSON.stringify({ adminUserId: id, username }));
} finally {
  await pool.end();
}
