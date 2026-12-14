export type Urgency = 'none' | 'overdue' | 'critical' | 'soon' | 'normal';

export interface DeadlineInfo {
  urgency: Urgency;
  /** Human text, e.g. "Due in 2 days 3 hours", "Overdue by 5 hours", "No deadline". */
  label: string;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function span(ms: number): string {
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MIN);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (d > 0) return h > 0 ? `${plural(d, 'day')} ${plural(h, 'hour')}` : plural(d, 'day');
  if (h > 0) return m > 0 ? `${plural(h, 'hour')} ${plural(m, 'minute')}` : plural(h, 'hour');
  return plural(Math.max(m, 1), 'minute');
}

/**
 * Urgency of an evidence deadline: overdue, under 24 h ("critical"), under 72 h ("soon"),
 * later ("normal"). Only meaningful while a response is still possible; settled or submitted
 * cases show no countdown.
 */
export function deadlineInfo(dueBy: string | null, now: number, active: boolean): DeadlineInfo {
  if (!dueBy || !active) return { urgency: 'none', label: active ? 'No deadline' : '—' };
  const ms = Date.parse(dueBy) - now;
  if (Number.isNaN(ms)) return { urgency: 'none', label: 'No deadline' };
  if (ms <= 0) return { urgency: 'overdue', label: `Overdue by ${span(-ms)}` };
  if (ms < DAY) return { urgency: 'critical', label: `Due in ${span(ms)}` };
  if (ms < 3 * DAY) return { urgency: 'soon', label: `Due in ${span(ms)}` };
  return { urgency: 'normal', label: `Due in ${span(ms)}` };
}
