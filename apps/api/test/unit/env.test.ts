import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';

describe('loadEnv', () => {
  it('applies defaults when only required values are set', () => {
    const env = loadEnv({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' });
    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      LOG_LEVEL: 'info',
    });
  });

  it('coerces PORT from a string', () => {
    const env = loadEnv({ DATABASE_URL: 'postgres://localhost/db', PORT: '8080' });
    expect(env.PORT).toBe(8080);
  });

  it('fails fast with a readable message when DATABASE_URL is missing', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadEnv({ DATABASE_URL: 'postgres://localhost/db', PORT: '70000' })).toThrow(
      /PORT/,
    );
  });
});
