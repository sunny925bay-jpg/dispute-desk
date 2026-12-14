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

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
  test: {
    include: ['test/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
