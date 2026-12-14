import type { DisputeStatus, TimelineEvent } from '../api/types';

export const STATUS_LABEL: Record<DisputeStatus, string> = {
  opened: 'Opened',
  evidence_due: 'Evidence due',
  submitted: 'Submitted',
  won: 'Won',
  lost: 'Lost',
  expired: 'Expired',
};

export const ACCOUNT_LABEL: Record<string, string> = {
  merchant_balance: 'Merchant balance',
  disputed_funds_held: 'Disputed funds held',
  dispute_fees: 'Dispute fees',
  dispute_losses: 'Dispute losses',
  customer_refunds: 'Customer refunds',
};

export const ACTOR_LABEL: Record<TimelineEvent['actorType'], string> = {
  stripe_webhook: 'Stripe',
  sweeper: 'Deadline sweeper',
  agent: 'Agent',
  system: 'System',
};

export function describeEvent(e: TimelineEvent): string {
  switch (e.type) {
    case 'created':
      return 'Case opened';
    case 'status_changed':
      return `Status changed to ${e.toStatus ? STATUS_LABEL[e.toStatus] : '?'}`;
    case 'details_changed':
      return 'Case details updated';
    case 'note_added':
      return 'Note added';
    case 'refund_issued':
      return 'Refund issued';
  }
}
