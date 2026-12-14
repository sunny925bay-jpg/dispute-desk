import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end: the real API (fresh throwaway e2e database, worker + sweeper running) and a
 * production build of the web app served by `vite preview`, which proxies /api to the API so
 * the browser sees one origin exactly as in production.
 *
 * Run with `npm run e2e -w @dispute-desk/web` (builds both apps first). Needs Postgres.
 */
const API_PORT = 3100;
const WEB_PORT = 4173;
export const E2E = {
  web: `http://127.0.0.1:${String(WEB_PORT)}`,
  api: `http://127.0.0.1:${String(API_PORT)}`,
  secret: 'whsec_e2e_local_only_not_a_real_secret',
  admin: { username: 'admin', password: 'e2e-admin-password' },
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  timeout: 30_000,
  use: {
    baseURL: E2E.web,
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /seed\.setup\.ts/ },
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['setup'],
      testIgnore: /seed\.setup\.ts/,
    },
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'] },
      dependencies: ['setup'],
      testMatch: /(a11y|mobile)\.spec\.ts/,
    },
  ],
  webServer: [
    {
      command: 'node ../api/dist/scripts/e2e-server.js',
      url: `${E2E.api}/readyz`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        E2E_DATABASE_URL:
          process.env.E2E_DATABASE_URL ??
          'postgres://dispute:dispute@localhost:5432/dispute_desk_e2e',
        PORT: String(API_PORT),
        HOST: '127.0.0.1',
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        STRIPE_WEBHOOK_SECRET: E2E.secret,
        DISPUTE_FEE_DEFAULTS: JSON.stringify({
          USD: { received: 1500, countered: 1500 },
          EUR: { received: 1500, countered: 1500 },
          JPY: { received: 2000, countered: 2000 },
        }),
        ADMIN_USERNAME: E2E.admin.username,
        ADMIN_PASSWORD: E2E.admin.password,
        SWEEPER_INTERVAL_MS: '5000',
      },
    },
    {
      command: `npx vite preview --port ${String(WEB_PORT)} --strictPort --host 127.0.0.1`,
      url: E2E.web,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { API_URL: E2E.api },
    },
  ],
});
