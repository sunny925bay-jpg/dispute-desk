import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The web app talks to the API on the SAME origin (ADR-016): in dev and `vite preview` these
// paths are proxied to the API; in production the host rewrites them (docs/DEPLOY.md).
const API_URL = process.env.API_URL ?? 'http://localhost:3000';
const proxy = {
  '/api': { target: API_URL, changeOrigin: false },
  '/healthz': { target: API_URL },
  '/readyz': { target: API_URL },
};

// Same policy as nginx.conf.template and vercel.json: the e2e suite runs under it, so a change
// that needs inline scripts/styles or a third-party origin fails the tests, not production.
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy, headers: { 'Content-Security-Policy': CSP } },
  test: {
    include: ['test/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      // Unit-tested logic only. React pages and components run in a real browser in the
      // Playwright suite (e2e/), which this report does not measure.
      include: ['src/lib/**/*.ts', 'src/api/client.ts'],
      reporter: ['text-summary', 'text'],
      reportsDirectory: 'coverage',
      // Just below the coverage measured on 2026-12-14 (88.8 / 93.25 / 75 / 91.17, BENCHMARKS.md).
      thresholds: { statements: 86, branches: 90, functions: 72, lines: 88 },
    },
  },
});
