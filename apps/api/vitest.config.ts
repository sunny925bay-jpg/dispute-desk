import path from 'node:path';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

// Load the repo-root .env (gitignored) for local runs. Real environment variables win, so CI's
// DATABASE_URL is never overridden.
const rootEnv = loadEnv('test', path.resolve(import.meta.dirname, '../..'), '');
for (const [key, value] of Object.entries(rootEnv)) {
  process.env[key] ??= value;
}

export default defineConfig({
  test: {
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Process entry points and CLI wrappers are exercised by e2e / manual runs, not unit tests.
      exclude: ['src/main.ts', 'src/scripts/**', 'src/bench/**'],
      reporter: ['text-summary', 'text', 'html', 'json-summary'],
      reportsDirectory: 'coverage',
      // Set just below the coverage measured on 2026-12-14 (94.61 / 85.34 / 94.44 / 96.65,
      // docs/BENCHMARKS.md#coverage) so CI fails on a real drop, not on noise.
      thresholds: { statements: 92, branches: 82, functions: 92, lines: 94 },
    },
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'] },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup: ['test/support/global-setup.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
