#!/usr/bin/env node
// Capture the README screenshots from a running local demo (`npm run demo`).
//   node scripts/screenshots.mjs [baseUrl] [username] [password]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:5173';
const username = process.argv[3] ?? process.env.ADMIN_USERNAME ?? 'admin';
const password = process.argv[4] ?? process.env.ADMIN_PASSWORD ?? '';
mkdirSync('docs/img', { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1280, height: 860 },
  deviceScaleFactor: 2,
});
await page.goto(`${base}/login`);
await page.getByLabel('Username').fill(username);
await page.getByLabel('Password').fill(password);
await page.getByRole('button', { name: 'Sign in' }).click();
await page.getByRole('table').waitFor();
await page.screenshot({ path: 'docs/img/list.png' });

// The seeded case with a note and a partial refund (key a3).
const res = await page.request.get(`${base}/api/disputes?q=dp_seeddemoa3&limit=1`);
const { items } = await res.json();
await page.goto(`${base}/disputes/${String(items[0].id)}`);
await page.getByRole('heading', { name: 'Timeline' }).waitFor();
await page.screenshot({ path: 'docs/img/detail.png', fullPage: true });

await page.goto(`${base}/ledger`);
await page.getByRole('heading', { level: 2, name: /Trial balance/ }).waitFor();
await page.screenshot({ path: 'docs/img/ledger.png', fullPage: true });
await browser.close();
console.log('wrote docs/img/list.png, detail.png, ledger.png');
