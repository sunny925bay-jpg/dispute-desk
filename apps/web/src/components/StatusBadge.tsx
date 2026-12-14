import type { DisputeStatus } from '../api/types';
import { STATUS_LABEL } from '../lib/labels';
import styles from './StatusBadge.module.css';

export function StatusBadge({ status }: { status: DisputeStatus }) {
  return <span className={`${styles.badge} ${styles[status]}`}>{STATUS_LABEL[status]}</span>;
}
