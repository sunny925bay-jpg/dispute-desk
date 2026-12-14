import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createPool } from '../../src/db/pg.js';
import { TEST_SECRET, testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { signIn } from '../support/session.js';

const db = useTestDatabase();
const API_DIR = path.resolve(import.meta.dirname, '../..');

describe('health, readiness, request ids, logging and errors', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp(db.pool);
  });
  afterAll(async () => {
    await app.close();
  });

  it('/healthz is 200 without touching the database', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('/readyz is 200 when the database is reachable and fully migrated', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', migrations: 5 });
  });

  it('/readyz is 503 while shutting down', async () => {
    const draining = await buildApp({
      pool: db.pool,
      webhookSecret: TEST_SECRET,
      isShuttingDown: () => true,
    });
    try {
      const res = await draining.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'shutting_down' });
    } finally {
      await draining.close();
    }
  });

  it('/readyz is 503 (not a crash) when the database is unreachable', async () => {
    const dead = createPool('postgres://nobody:x@127.0.0.1:1/none', 1, () => undefined);
    const offline = await buildApp({ pool: dead, webhookSecret: TEST_SECRET });
    try {
      const res = await offline.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'database_unreachable' });
    } finally {
      await offline.close();
      await dead.end();
    }
  });

  it('generates a request id, honours a well-formed incoming one, and replaces a malformed one', async () => {
    const gen = await app.inject({ method: 'GET', url: '/healthz' });
    expect(gen.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const kept = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'lb-abc.123' },
    });
    expect(kept.headers['x-request-id']).toBe('lb-abc.123');
    const bad = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'x\nforged log line' },
    });
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('writes structured JSON logs carrying the request id, without cookies or secrets', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
        cb();
      },
    });
    const logged = await buildApp({
      pool: db.pool,
      webhookSecret: TEST_SECRET,
      logger: { level: 'info', stream, redact: ['req.headers.cookie'] },
    });
    try {
      const s = await signIn(logged, db.pool);
      await logged.inject({
        method: 'GET',
        url: '/api/disputes',
        headers: { cookie: s.cookie, 'x-request-id': 'req-under-test' },
      });
    } finally {
      await logged.close();
    }
    const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.length).toBeGreaterThan(0);
    const mine = records.filter((r) => r.reqId === 'req-under-test');
    expect(mine.map((r) => r.msg)).toEqual(['incoming request', 'request completed']);
    expect(mine[1]).toMatchObject({ res: { statusCode: 200 }, level: 30 });
    const all = lines.join('\n');
    expect(all).not.toMatch(/dd_session=/);
    expect(all).not.toContain('correct horse battery staple');
  });

  it('never leaks internal error details: an unexpected failure is a generic 500 with a request id', async () => {
    const broken = createPool(db.url, 1, () => undefined);
    const fragile = await buildApp({ pool: broken, webhookSecret: TEST_SECRET });
    try {
      await broken.end(); // every query now throws "Cannot use a pool after calling end on the pool"
      const res = await fragile.inject({
        method: 'GET',
        url: '/api/disputes',
        headers: { cookie: 'dd_session=' + 'a'.repeat(43) },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({
        error: {
          code: 'internal',
          message: 'internal server error',
          requestId: res.headers['x-request-id'],
        },
      });
      expect(res.body).not.toMatch(/pool|end/i);
    } finally {
      await fragile.close();
    }
  });

  it('unknown routes get the same error shape with 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope?secret=1' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: { code: 'not_found', message: 'no route for GET /api/nope' },
    });
  });
});

describe('graceful shutdown of the real process', () => {
  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: API_DIR, stdio: 'ignore' });
  }, 120_000);

  it('on SIGTERM: readiness drops, in-flight work finishes, the pool closes, exit code 0', async () => {
    const port = 3900 + Math.floor(Math.random() * 90);
    const child = spawn(process.execPath, ['dist/main.js'], {
      cwd: API_DIR,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        PORT: String(port),
        HOST: '127.0.0.1',
        DATABASE_URL: db.url,
        STRIPE_WEBHOOK_SECRET: TEST_SECRET,
        LOG_LEVEL: 'info',
        WORKER_POLL_MS: '60000', // the worker will be asleep in its poll wait: SIGTERM must wake it
        SWEEPER_INTERVAL_MS: '3600000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    try {
      for (let i = 0; i < 100 && !out.includes('Server listening'); i++)
        await new Promise((r) => setTimeout(r, 100));
      expect(out).toContain('Server listening');
      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(ready.status).toBe(200);

      const started = Date.now();
      child.kill('SIGTERM');
      const [code] = (await once(child, 'exit')) as [number | null];
      expect(code).toBe(0);
      expect(Date.now() - started).toBeLessThan(10_000); // did not wait out the 60 s poll
      expect(out).toContain('"msg":"shutting down"');
      expect(out).toContain('"msg":"shutdown complete"');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 60_000);
});
