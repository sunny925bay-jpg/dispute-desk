#!/usr/bin/env node
// One-command local demo (README quickstart step 5):
//   1. build and start the API (migrations, outbox worker, deadline sweeper) on :3000
//   2. create the admin user from ADMIN_USERNAME / ADMIN_PASSWORD in .env
//   3. seed 12 demo disputes through signed webhooks (the real code path)
//   4. start the web app on http://localhost:5173 (proxies /api to the API)
// Ctrl+C stops everything. Creates .env from .env.example if missing and starts Postgres with
// docker compose, so a fresh clone needs only: npm ci && npm run demo.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';

if (!existsSync('.env')) {
  copyFileSync('.env.example', '.env');
  console.log('Created .env from .env.example (local-only placeholder values).');
}
{
  const r = spawnSync('docker', ['compose', 'up', '-d', '--wait', 'postgres'], {
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    console.error('Could not start Postgres with docker compose. Is Docker running?');
    process.exit(1);
  }
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = [];
const stopAll = () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
};
process.on('SIGINT', () => {
  stopAll();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopAll();
  process.exit(0);
});

const step = (msg) => console.log(`\n▶ ${msg}`);
const run = (args) => {
  const r = spawnSync(npm, args, { stdio: 'inherit' });
  if (r.status !== 0) {
    stopAll();
    process.exit(r.status ?? 1);
  }
};

step('Waiting for Postgres to accept connections');
{
  // `docker compose up -d` returns before Postgres is ready, and a brand-new Postgres restarts
  // once during first-time initialisation. Wait until a real query succeeds twice in a row.
  const { default: pg } = await import('pg');
  const url = (await import('node:fs'))
    .readFileSync('.env', 'utf8')
    .match(/^DATABASE_URL=(.*)$/m)?.[1];
  let okInARow = 0;
  for (let i = 0; i < 120 && okInARow < 2; i++) {
    const c = new pg.Client({ connectionString: url });
    c.on('error', () => undefined);
    try {
      await c.connect();
      await c.query('SELECT 1');
      okInARow += 1;
    } catch {
      okInARow = 0;
    } finally {
      await c.end().catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (okInARow < 2) {
    console.error('Postgres is not reachable. Run: docker compose up -d --wait postgres');
    process.exit(1);
  }
}

step('Building the API');
run(['run', 'build', '-w', '@dispute-desk/api']);

step('Starting the API on http://localhost:3000 (migrations, worker, sweeper)');
const api = spawn(process.execPath, ['--env-file=../../.env', 'dist/main.js'], {
  cwd: 'apps/api',
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, RUN_MIGRATIONS: 'true', LOG_LEVEL: 'warn' },
});
children.push(api);
let ready = false;
for (let i = 0; i < 120 && !ready; i++) {
  await new Promise((r) => setTimeout(r, 500));
  ready = await fetch('http://localhost:3000/readyz').then(
    (r) => r.ok,
    () => false,
  );
}
if (!ready) {
  console.error('The API did not become ready. Is Postgres up (docker compose up -d postgres)?');
  stopAll();
  process.exit(1);
}

step('Creating the admin user (from .env)');
run(['run', 'admin:create', '-w', '@dispute-desk/api', '--silent']);

step('Seeding demo disputes through signed webhooks');
run(['run', 'seed', '-w', '@dispute-desk/api', '--silent']);

step('Starting the web app');
const web = spawn(npm, ['run', 'dev', '-w', '@dispute-desk/web', '--', '--strictPort'], {
  stdio: 'inherit',
});
children.push(web);
// Announce the URL only once the web app answers, through its proxy to the API.
let webReady = false;
for (let i = 0; i < 120 && !webReady; i++) {
  await new Promise((r) => setTimeout(r, 500));
  webReady = await fetch('http://localhost:5173/readyz').then(
    (r) => r.ok,
    () => false,
  );
}
if (!webReady) {
  console.error('The web app did not answer on http://localhost:5173 (is the port free?).');
  stopAll();
  process.exit(1);
}
console.log(
  '\n✔ Open http://localhost:5173 and sign in with ADMIN_USERNAME / ADMIN_PASSWORD from .env (Ctrl+C to stop).',
);
web.on('exit', () => {
  stopAll();
  process.exit(0);
});
api.on('exit', (code) => {
  if (code !== null && code !== 0) console.error(`API exited with code ${String(code)}`);
});
