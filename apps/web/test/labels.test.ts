import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { ACCOUNT_LABEL, ACTOR_LABEL, STATUS_LABEL, describeEvent } from '../src/lib/labels';

const ev = (over: Partial<TimelineEvent>): TimelineEvent => ({
  id: 1,
  type: 'created',
  fromStatus: null,
  toStatus: null,
  actorType: 'system',
  actorId: 'x',
  cause: null,
  data: {},
  createdAt: '2027-01-01T00:00:00Z',
  ...over,
});

describe('labels', () => {
  it.each<[Partial<TimelineEvent>, string]>([
    [{ type: 'created' }, 'Case opened'],
    [
      { type: 'status_changed', fromStatus: 'opened', toStatus: 'evidence_due' },
      'Status changed to Evidence due',
    ],
    [{ type: 'status_changed', fromStatus: 'submitted', toStatus: 'won' }, 'Status changed to Won'],
    [{ type: 'details_changed' }, 'Case details updated'],
    [{ type: 'note_added' }, 'Note added'],
    [{ type: 'refund_issued' }, 'Refund issued'],
  ])('describes %j as %s', (over, text) => {
    expect(describeEvent(ev(over))).toBe(text);
  });

  it('has a human label for every status, actor and ledger account', () => {
    expect(Object.keys(STATUS_LABEL).sort()).toEqual([
      'evidence_due',
      'expired',
      'lost',
      'opened',
      'submitted',
      'won',
    ]);
    expect(Object.keys(ACTOR_LABEL).sort()).toEqual([
      'agent',
      'stripe_webhook',
      'sweeper',
      'system',
    ]);
    expect(Object.keys(ACCOUNT_LABEL).sort()).toEqual([
      'customer_refunds',
      'dispute_fees',
      'dispute_losses',
      'disputed_funds_held',
      'merchant_balance',
    ]);
  });
});
