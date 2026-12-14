import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  ServerWakingError,
  WAKE_RETRIES,
  api,
  retryDelay,
  sessionEndedStore,
  setCsrfToken,
  setFetch,
  shouldRetry,
  wakeStore,
} from '../src/api/client';

function respond(status: number, body?: unknown): typeof fetch {
  return () =>
    Promise.resolve(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
}

afterEach(() => {
  setCsrfToken(null);
});

describe('api client', () => {
  it('parses the API error shape into ApiError', async () => {
    setFetch(
      respond(409, {
        error: {
          code: 'version_conflict',
          message: 'changed',
          requestId: 'r1',
          details: { currentVersion: 3 },
        },
      }),
    );
    const err: unknown = await api('POST', '/api/x', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409,
      code: 'version_conflict',
      requestId: 'r1',
      details: { currentVersion: 3 },
    });
  });

  it('sends the CSRF token on writes only, with same-origin credentials', async () => {
    const seen: RequestInit[] = [];
    setFetch((_url, init) => {
      seen.push(init ?? {});
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    setCsrfToken('tok');
    await api('GET', '/api/a');
    await api('POST', '/api/b', { x: 1 });
    expect((seen[0]?.headers as Record<string, string>)['x-csrf-token']).toBeUndefined();
    expect((seen[1]?.headers as Record<string, string>)['x-csrf-token']).toBe('tok');
    expect(seen.every((i) => i.credentials === 'same-origin')).toBe(true);
  });

  it.each([502, 503, 504])(
    'treats %i from the host as "server waking", and flips the wake signal',
    async (status) => {
      setFetch(respond(status));
      await expect(api('GET', '/api/disputes')).rejects.toBeInstanceOf(ServerWakingError);
      expect(wakeStore.get()).toBe(true);
      setFetch(respond(200, {}));
      await api('GET', '/api/disputes');
      expect(wakeStore.get()).toBe(false);
    },
  );

  it('treats a network failure as "server waking"', async () => {
    setFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(api('GET', '/api/disputes')).rejects.toBeInstanceOf(ServerWakingError);
  });

  it('retries while waking (about 82 s in total) but never retries 4xx', () => {
    expect(shouldRetry(WAKE_RETRIES - 1, new ServerWakingError('x'))).toBe(true);
    expect(shouldRetry(WAKE_RETRIES, new ServerWakingError('x'))).toBe(false);
    let total = 0;
    for (let i = 0; i < WAKE_RETRIES; i++) total += retryDelay(i);
    expect(total).toBe(82_000);
    expect(shouldRetry(0, new ApiError(401, 'unauthenticated', 'x'))).toBe(false);
    expect(shouldRetry(0, new ApiError(409, 'version_conflict', 'x'))).toBe(false);
    expect(shouldRetry(0, new ApiError(500, 'internal', 'x'))).toBe(true);
  });

  it('a 401 anywhere except sign-in flags the session as ended', async () => {
    sessionEndedStore.set(false);
    setFetch(respond(401, { error: { code: 'invalid_credentials', message: 'no' } }));
    await api('POST', '/api/auth/login', {}).catch(() => undefined);
    expect(sessionEndedStore.get()).toBe(false);
    setFetch(respond(401, { error: { code: 'unauthenticated', message: 'sign in first' } }));
    await api('GET', '/api/ledger/trial-balance').catch(() => undefined);
    expect(sessionEndedStore.get()).toBe(true);
    sessionEndedStore.set(false);
  });
});
