import { expect } from 'vitest';

/** SQLSTATEs raised by the schema (see the disputes migration header). */
export const SQLSTATE = {
  illegalTransition: 'DD001',
  unbalanced: 'DD002',
  immutable: 'DD003',
  ledgerInconsistent: 'DD004',
  noActor: 'DD005',
  uniqueViolation: '23505',
  checkViolation: '23514',
} as const;

export function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

/** Assert the promise rejects with a Postgres error of the given SQLSTATE. */
export async function expectPgError(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected SQLSTATE ${code}, but nothing was thrown`).toBeDefined();
  expect(pgCode(caught), String(caught)).toBe(code);
}
