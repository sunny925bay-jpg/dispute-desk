/**
 * Thin fetch wrapper for the same-origin API.
 *
 * - Sends cookies (same origin) and the CSRF token on writes.
 * - Turns error responses into ApiError with the API's { error: { code, message, requestId } }.
 * - Recognises a sleeping free-tier server (network failure, or 502/503/504 from the host's
 *   proxy while the instance boots) as ServerWakingError, which callers retry while the UI
 *   shows "waking up the server".
 */

export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export class ServerWakingError extends Error {
  override name = 'ServerWakingError';
}

let csrfToken: string | null = null;
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

// --- "waking up" signal, readable from React via useSyncExternalStore -------------------------
let waking = false;
const listeners = new Set<() => void>();
function setWaking(v: boolean): void {
  if (waking === v) return;
  waking = v;
  for (const l of listeners) l();
}
/** Called when a query has finally given up, so the banner never claims to still be retrying. */
export function clearWaking(): void {
  setWaking(false);
}

// --- "session ended" signal: any 401 outside sign-in sends the agent back to /login ----------
let sessionEnded = false;
const sessionListeners = new Set<() => void>();
export const sessionEndedStore = {
  subscribe: (l: () => void): (() => void) => {
    sessionListeners.add(l);
    return () => {
      sessionListeners.delete(l);
    };
  },
  get: (): boolean => sessionEnded,
  set: (v: boolean): void => {
    if (sessionEnded === v) return;
    sessionEnded = v;
    for (const l of sessionListeners) l();
  },
};

export const wakeStore = {
  subscribe: (l: () => void): (() => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
  get: (): boolean => waking,
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);
/** Test hook. */
export function setFetch(f: FetchLike): void {
  fetchImpl = f;
}

function isErrorBody(
  v: unknown,
): v is { error: { code: string; message: string; requestId?: string; details?: unknown } } {
  if (typeof v !== 'object' || v === null || !('error' in v)) return false;
  const e = v.error;
  return typeof e === 'object' && e !== null && 'code' in e && 'message' in e;
}

export async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;

  let res: Response;
  try {
    res = await fetchImpl(path, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    setWaking(true);
    throw new ServerWakingError('the server is not reachable yet');
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    // Our own API answers 503 from /readyz only; behind a host proxy these mean "booting".
    setWaking(true);
    throw new ServerWakingError(`the server answered ${res.status} while starting`);
  }
  setWaking(false);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // non-JSON body
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/login')) sessionEndedStore.set(true);
    if (isErrorBody(json)) {
      throw new ApiError(
        res.status,
        json.error.code,
        json.error.message,
        json.error.requestId,
        json.error.details,
      );
    }
    throw new ApiError(res.status, 'http_error', `request failed with status ${res.status}`);
  }
  return json as T;
}

/**
 * React Query retry policy: keep retrying while the server wakes, never retry 4xx.
 * 18 retries with retryDelay below wait 1+2+4+15×5 = 82 s in total, about a Render cold start.
 */
export const WAKE_RETRIES = 18;
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ServerWakingError) return failureCount < WAKE_RETRIES;
  if (error instanceof ApiError) return error.status >= 500 && failureCount < 2;
  return failureCount < 2;
}

export function retryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 5000);
}
