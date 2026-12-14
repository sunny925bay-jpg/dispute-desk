import type { ReactNode } from 'react';
import { ApiError, ServerWakingError } from '../api/client';
import styles from './States.module.css';

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className={styles.loading} role="status" aria-live="polite">
      <span className={styles.spinner} aria-hidden="true" />
      {label}
    </p>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className={styles.empty}>{children}</p>;
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message =
    error instanceof ServerWakingError
      ? 'The server is still waking up. Please try again in a moment.'
      : error instanceof ApiError
        ? `${error.message}${error.requestId ? ` (request ${error.requestId})` : ''}`
        : 'Something went wrong.';
  return (
    <div className={styles.error} role="alert">
      <p>{message}</p>
      {onRetry ? (
        <button type="button" className="button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
