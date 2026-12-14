import { describe, expect, it } from 'vitest';
import { parseSafeInt8 } from '../../src/db/pg.js';

describe('parseSafeInt8', () => {
  it.each([
    ['0', 0],
    ['-42', -42],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ['-9007199254740991', Number.MIN_SAFE_INTEGER],
  ])('parses %s exactly', (text, expected) => {
    expect(parseSafeInt8(text)).toBe(expected);
  });

  it.each(['9007199254740992', '-9007199254740992', '9223372036854775807'])(
    'refuses %s rather than silently rounding it',
    (text) => {
      expect(() => parseSafeInt8(text)).toThrow(RangeError);
    },
  );
});

describe('createPool', () => {
  it('handles idle-connection errors instead of crashing the process', async () => {
    const { createPool } = await import('../../src/db/pg.js');
    const seen: string[] = [];
    const pool = createPool('postgres://unused@localhost/none', 1, (err) => seen.push(err.message));
    expect(pool.listenerCount('error')).toBe(1);
    pool.emit('error', new Error('terminating connection due to administrator command'));
    expect(seen).toEqual(['terminating connection due to administrator command']);
    await pool.end();
  });
});
