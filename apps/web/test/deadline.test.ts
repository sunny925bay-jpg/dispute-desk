import { describe, expect, it } from 'vitest';
import { deadlineInfo } from '../src/lib/deadline';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const H = 3_600_000;

describe('deadlineInfo', () => {
  it.each([
    [-5 * H, 'overdue', 'Overdue by 5 hours'],
    [-1, 'overdue', 'Overdue by 1 minute'],
    [0, 'overdue', 'Overdue by 1 minute'],
    [30 * 60_000, 'critical', 'Due in 30 minutes'],
    [23 * H + 59 * 60_000, 'critical', 'Due in 23 hours 59 minutes'],
    [24 * H, 'soon', 'Due in 1 day'],
    [71 * H, 'soon', 'Due in 2 days 23 hours'],
    [72 * H, 'normal', 'Due in 3 days'],
    [10 * 24 * H + 2 * H, 'normal', 'Due in 10 days 2 hours'],
  ])('%i ms from now -> %s "%s"', (offset, urgency, label) => {
    expect(deadlineInfo(at(offset), NOW, true)).toEqual({ urgency, label });
  });

  it('shows no countdown when there is no deadline or the case is no longer awaiting evidence', () => {
    expect(deadlineInfo(null, NOW, true)).toEqual({ urgency: 'none', label: 'No deadline' });
    expect(deadlineInfo(at(-H), NOW, false)).toEqual({ urgency: 'none', label: '—' });
    expect(deadlineInfo('not a date', NOW, true)).toEqual({
      urgency: 'none',
      label: 'No deadline',
    });
  });
});
