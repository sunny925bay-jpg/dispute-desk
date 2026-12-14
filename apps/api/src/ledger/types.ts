/** Ledger account codes. Must match the rows seeded by the ledger migration. */
export const ACCOUNT = {
  merchantBalance: 'merchant_balance',
  disputedFundsHeld: 'disputed_funds_held',
  disputeFees: 'dispute_fees',
  disputeLosses: 'dispute_losses',
  customerRefunds: 'customer_refunds',
} as const;

export type AccountCode = (typeof ACCOUNT)[keyof typeof ACCOUNT];

export type JournalEntryKind =
  | 'dispute_opened'
  | 'evidence_submitted'
  | 'dispute_won'
  | 'funds_written_off'
  | 'partial_refund'
  | 'adjustment'
  | 'reversal';

/** Signed amount: positive = debit, negative = credit. Integer minor units. */
export interface PostingDraft {
  account: AccountCode;
  currency: string;
  amountCents: number;
}

export interface JournalEntryDraft {
  kind: JournalEntryKind;
  disputeId: number | null;
  description: string;
  postings: PostingDraft[];
}

/** The money facts of a dispute that ledger entries are derived from. */
export interface DisputeMoney {
  id: number;
  amountCents: number;
  currency: string;
}
