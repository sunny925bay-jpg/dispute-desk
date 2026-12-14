import argon2 from 'argon2';

/**
 * argon2id with the library's defaults (m=64 MiB, t=3, p=4 in argon2 0.45), which meet OWASP's
 * minimum recommendation for argon2id.
 */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12) throw new Error('admin password must be at least 12 characters');
  return argon2.hash(password, { type: argon2.argon2id });
}

let dummyHash: Promise<string> | undefined;

/**
 * Verify a password. When there is no such user, still spend the same time verifying against a
 * dummy hash, so response timing does not reveal which usernames exist.
 */
export async function verifyPassword(hash: string | undefined, password: string): Promise<boolean> {
  if (hash === undefined) {
    dummyHash ??= argon2.hash('dummy-password-for-timing', { type: argon2.argon2id });
    await argon2.verify(await dummyHash, password).catch(() => false);
    return false;
  }
  return argon2.verify(hash, password).catch(() => false);
}
