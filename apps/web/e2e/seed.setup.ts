import { spawnSync } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { E2E } from '../playwright.config';

test('seed demo data through signed webhooks and the API', () => {
  const r = spawnSync(process.execPath, ['../api/dist/scripts/seed.js'], {
    env: {
      PATH: process.env.PATH,
      API_URL: E2E.api,
      STRIPE_WEBHOOK_SECRET: E2E.secret,
      ADMIN_USERNAME: E2E.admin.username,
      ADMIN_PASSWORD: E2E.admin.password,
      SEED_TAG: 'e2e',
    },
    encoding: 'utf8',
    timeout: 90_000,
  });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toContain('"cases":12');
});
