import { useEffect, useState } from 'react';
import type { DisputeStatus } from '../api/types';
import { deadlineInfo } from '../lib/deadline';
import styles from './Deadline.module.css';

const ICON: Record<string, string> = {
  overdue: '⛔',
  critical: '⚠',
  soon: '◷',
  normal: '',
  none: '',
};

/** Re-render every 30 s so countdowns stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      clearInterval(t);
    };
  }, [intervalMs]);
  return now;
}

export function Deadline({ dueBy, status }: { dueBy: string | null; status: DisputeStatus }) {
  const now = useNow();
  const active = status === 'opened' || status === 'evidence_due';
  const info = deadlineInfo(dueBy, now, active);
  return (
    <span className={`${styles.deadline} ${styles[info.urgency]}`}>
      {ICON[info.urgency] ? <span aria-hidden="true">{ICON[info.urgency]} </span> : null}
      {dueBy && active ? (
        <time dateTime={dueBy} title={new Date(dueBy).toLocaleString()}>
          {info.label}
        </time>
      ) : (
        info.label
      )}
    </span>
  );
}
