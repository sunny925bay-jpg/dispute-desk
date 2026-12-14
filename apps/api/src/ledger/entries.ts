import { ACCOUNT, type DisputeMoney, type JournalEntryDraft, type PostingDraft } from './types.js';

/**
 * Pure builders for the dispute lifecycle's journal entries (see ADR-002).
 * Fee amounts are always parameters: this module never knows what a fee costs.
 */

function assertCents(value: number, what: string, { positive }: { positive: boolean }): void {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) {
    throw new RangeError(
      `${what} must be a ${positive ? 'positive' : 'non-negative'} integer number of cents, got ${value}`,
    );
  }
}

function assertCurrency(currency: string): void {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new RangeError(
      `currency must be an upper-case ISO 4217 code, got ${JSON.stringify(currency)}`,
    );
  }
}

function validateDispute(d: DisputeMoney): void {
  assertCents(d.amountCents, 'dispute amount', { positive: true });
  assertCurrency(d.currency);
}

/** Debit `debit`, credit `credit`, same amount. Omitted entirely when the amount is 0. */
function transfer(
  debit: PostingDraft['account'],
  credit: PostingDraft['account'],
  currency: string,
  amountCents: number,
): PostingDraft[] {
  if (amountCents === 0) return [];
  return [
    { account: debit, currency, amountCents },
    { account: credit, currency, amountCents: -amountCents },
  ];
}

/** Dispute opened: hold the disputed funds and expense the (never returned) received fee. */
/** Appended to an entry's description so the ledger says where a fee amount came from. */
function feeNote(label: string, source: string | undefined): string {
  return source ? ` [${label} source: ${source}]` : '';
}

export function disputeOpenedEntry(
  d: DisputeMoney,
  receivedFeeCents: number,
  receivedFeeSource?: string,
): JournalEntryDraft {
  validateDispute(d);
  assertCents(receivedFeeCents, 'received fee', { positive: false });
  return {
    kind: 'dispute_opened',
    disputeId: d.id,
    description: `Dispute opened: disputed funds held, received fee expensed${feeNote('received fee', receivedFeeSource)}`,
    postings: [
      ...transfer(ACCOUNT.disputedFundsHeld, ACCOUNT.merchantBalance, d.currency, d.amountCents),
      ...transfer(ACCOUNT.disputeFees, ACCOUNT.merchantBalance, d.currency, receivedFeeCents),
    ],
  };
}

/**
 * Evidence submitted: expense the countered fee. Returns null for a zero fee, because an entry
 * with no postings is not a valid journal entry.
 */
export function evidenceSubmittedEntry(
  d: DisputeMoney,
  counteredFeeCents: number,
  counteredFeeSource?: string,
): JournalEntryDraft | null {
  validateDispute(d);
  assertCents(counteredFeeCents, 'countered fee', { positive: false });
  if (counteredFeeCents === 0) return null;
  return {
    kind: 'evidence_submitted',
    disputeId: d.id,
    description: `Evidence submitted: countered fee expensed${feeNote('countered fee', counteredFeeSource)}`,
    postings: transfer(ACCOUNT.disputeFees, ACCOUNT.merchantBalance, d.currency, counteredFeeCents),
  };
}

/**
 * Dispute won: release the held funds and return exactly the countered fee that was expensed.
 * The received fee is not returned.
 */
export function disputeWonEntry(
  d: DisputeMoney,
  counteredFeeExpensedCents: number,
): JournalEntryDraft {
  validateDispute(d);
  assertCents(counteredFeeExpensedCents, 'countered fee expensed', { positive: false });
  return {
    kind: 'dispute_won',
    disputeId: d.id,
    description: 'Dispute won: held funds released, countered fee returned',
    postings: [
      ...transfer(ACCOUNT.merchantBalance, ACCOUNT.disputedFundsHeld, d.currency, d.amountCents),
      ...transfer(
        ACCOUNT.merchantBalance,
        ACCOUNT.disputeFees,
        d.currency,
        counteredFeeExpensedCents,
      ),
    ],
  };
}

/** Dispute lost or expired: write off the held funds. Both fees stay expensed. */
export function fundsWrittenOffEntry(d: DisputeMoney): JournalEntryDraft {
  validateDispute(d);
  return {
    kind: 'funds_written_off',
    disputeId: d.id,
    description: 'Disputed funds written off',
    postings: transfer(ACCOUNT.disputeLosses, ACCOUNT.disputedFundsHeld, d.currency, d.amountCents),
  };
}

/**
 * Partial refund to the cardholder (ADR-015): expense it and pay it out of the merchant balance.
 * Held funds are untouched; the dispute's own outcome still settles them.
 */
export function partialRefundEntry(
  d: DisputeMoney,
  refundCents: number,
  note: string,
): JournalEntryDraft {
  validateDispute(d);
  assertCents(refundCents, 'refund', { positive: true });
  if (refundCents > d.amountCents) {
    throw new RangeError(`refund ${refundCents} exceeds the disputed amount ${d.amountCents}`);
  }
  return {
    kind: 'partial_refund',
    disputeId: d.id,
    description: `Partial refund to cardholder: ${note}`,
    postings: transfer(ACCOUNT.customerRefunds, ACCOUNT.merchantBalance, d.currency, refundCents),
  };
}

/** Throws unless every currency in the entry sums to zero and there are at least two postings. */
export function assertBalanced(entry: JournalEntryDraft): void {
  if (entry.postings.length < 2) {
    throw new Error(`journal entry ${entry.kind} needs at least 2 postings`);
  }
  const totals = new Map<string, number>();
  for (const p of entry.postings) {
    totals.set(p.currency, (totals.get(p.currency) ?? 0) + p.amountCents);
  }
  for (const [currency, total] of totals) {
    if (total !== 0)
      throw new Error(`journal entry ${entry.kind} is unbalanced in ${currency}: ${total}`);
  }
}
