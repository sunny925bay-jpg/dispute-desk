/** Mirrors of the API's response shapes (apps/api/src/disputes/queries.ts). */

export type DisputeStatus = 'opened' | 'evidence_due' | 'submitted' | 'won' | 'lost' | 'expired';
export const DISPUTE_STATUSES: readonly DisputeStatus[] = [
  'opened',
  'evidence_due',
  'submitted',
  'won',
  'lost',
  'expired',
];

export interface Money {
  amountCents: number;
  currency: string;
}

export interface DisputeSummary {
  id: number;
  stripeDisputeId: string;
  stripeChargeId: string;
  amount: Money;
  reason: string;
  status: DisputeStatus;
  evidenceDueBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface DisputePage {
  items: DisputeSummary[];
  nextCursor: string | null;
}

export interface TimelineEvent {
  id: number;
  type: 'created' | 'status_changed' | 'details_changed' | 'note_added' | 'refund_issued';
  fromStatus: DisputeStatus | null;
  toStatus: DisputeStatus | null;
  actorType: 'stripe_webhook' | 'sweeper' | 'agent' | 'system';
  actorId: string;
  cause: string | null;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface LedgerEntry {
  id: number;
  kind: string;
  description: string;
  createdAt: string;
  postings: { account: string; currency: string; amountCents: number }[];
}

export interface DisputeDetail {
  dispute: DisputeSummary;
  timeline: TimelineEvent[];
  ledger: LedgerEntry[];
  refunded: Money;
  refundable: Money;
  allowedActions: { submitEvidence: boolean; refund: boolean };
}

export interface TrialBalance {
  rows: {
    accountCode: string;
    currency: string;
    debitCents: number;
    creditCents: number;
    netCents: number;
  }[];
  totals: { currency: string; debitCents: number; creditCents: number; netCents: number }[];
  balanced: boolean;
}

export interface SessionInfo {
  username: string;
  csrfToken: string;
  expiresAt: string;
}
