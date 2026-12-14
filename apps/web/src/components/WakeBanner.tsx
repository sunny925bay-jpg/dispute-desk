import { useSyncExternalStore } from 'react';
import { wakeStore } from '../api/client';
import styles from './WakeBanner.module.css';

/** Shown while the free-tier API is cold-starting (requests fail or 502/503/504 and are retried). */
export function WakeBanner() {
  const waking = useSyncExternalStore(wakeStore.subscribe, wakeStore.get);
  return (
    <div role="status" aria-live="polite" className={waking ? styles.banner : styles.hidden}>
      {waking ? (
        <>
          <strong>Waking up the server…</strong> The demo runs on a free tier that sleeps when idle.
          The first request can take up to a minute; this page retries automatically.
        </>
      ) : null}
    </div>
  );
}
