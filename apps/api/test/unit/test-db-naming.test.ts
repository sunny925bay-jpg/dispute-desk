import { describe, expect, it } from 'vitest';
import {
  epochFromTestDbName,
  makeTestDbName,
  quoteIdent,
  withDatabase,
} from '../support/naming.js';

describe('test database naming', () => {
  it('generates unique, safely quotable names that embed their creation time', () => {
    const before = Date.now();
    const a = makeTestDbName('f');
    const b = makeTestDbName('f');
    expect(a).not.toBe(b);
    expect(quoteIdent(a)).toBe(`"${a}"`);
    const epoch = epochFromTestDbName(a);
    expect(epoch).not.toBeNull();
    expect(epoch).toBeGreaterThanOrEqual(before);
  });

  it.each(['x"; DROP DATABASE postgres; --', 'Upper', '1starts_with_digit', 'a'.repeat(64), ''])(
    'refuses to quote unsafe identifier %j',
    (name) => {
      expect(() => quoteIdent(name)).toThrow(/unsafe identifier/);
    },
  );

  it('never treats a non-harness database as garbage', () => {
    expect(epochFromTestDbName('dispute_desk')).toBeNull();
    expect(epochFromTestDbName('ddtest_tpl_notanumber_ab')).toBeNull();
  });

  it('swaps only the database in a connection string', () => {
    expect(withDatabase('postgres://u:p@h:5433/main?sslmode=disable', 'other')).toBe(
      'postgres://u:p@h:5433/other?sslmode=disable',
    );
  });
});
