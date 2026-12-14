import { randomBytes } from 'node:crypto';

/**
 * Builders for realistic Stripe TEST-MODE dispute events, used by tests, the local webhook
 * simulator and the seed script. The shape follows Stripe's API reference field names. It is
 * NOT a captured test-mode event: compare with a real `stripe trigger charge.dispute.created`
 * once test keys are available (PLAN.md 3.8).
 */

export interface DisputeEventOptions {
  type?: string;
  eventId?: string;
  disputeId?: string;
  chargeId?: string;
  amount?: number;
  currency?: string; // lower-case, as Stripe sends it
  reason?: string;
  status?: string;
  dueBy?: number | null; // unix seconds
  submissionCount?: number;
  /** Fee on the dispute's balance transaction; `null` omits balance_transactions entirely. */
  receivedFee?: number | null;
  counteredFee?: number | null;
  createdSec?: number;
}

const rand = (n = 12) =>
  randomBytes(n)
    .toString('hex')
    .slice(0, n * 2);

export function newStripeIds(): { disputeId: string; chargeId: string } {
  const s = rand(8);
  return { disputeId: `dp_test${s}`, chargeId: `ch_test${s}` };
}

export interface StripeEventFixture {
  id: string;
  object: 'event';
  type: string;
  livemode: boolean;
  created: number;
  data: { object: Record<string, unknown> & { id: string } };
  [key: string]: unknown;
}

export function disputeEvent(o: DisputeEventOptions = {}): StripeEventFixture {
  const now = o.createdSec ?? Math.floor(Date.now() / 1000);
  const ids = newStripeIds();
  const amount = o.amount ?? 4_200;
  const currency = o.currency ?? 'usd';
  const balanceTransactions: Record<string, unknown>[] = [];
  if (o.receivedFee !== null) {
    const fee = o.receivedFee ?? 1_500;
    balanceTransactions.push({
      id: `txn_test${rand(8)}`,
      object: 'balance_transaction',
      amount: -amount,
      currency,
      fee,
      fee_details: [{ amount: fee, currency, description: 'Dispute fee', type: 'stripe_fee' }],
      net: -amount - fee,
      reporting_category: 'dispute',
      type: 'adjustment',
    });
  }
  if (o.counteredFee !== undefined && o.counteredFee !== null) {
    balanceTransactions.push({
      id: `txn_test${rand(8)}`,
      object: 'balance_transaction',
      amount: 0,
      currency,
      fee: o.counteredFee,
      fee_details: [
        {
          amount: o.counteredFee,
          currency,
          description: 'Dispute countered fee',
          type: 'stripe_fee',
        },
      ],
      net: -o.counteredFee,
      reporting_category: 'dispute',
      type: 'adjustment',
    });
  }
  return {
    id: o.eventId ?? `evt_test${rand(12)}`,
    object: 'event',
    api_version: '2025-06-30.basil',
    created: now,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: o.type ?? 'charge.dispute.created',
    data: {
      object: {
        id: o.disputeId ?? ids.disputeId,
        object: 'dispute',
        amount,
        balance_transactions: o.receivedFee === null ? [] : balanceTransactions,
        charge: o.chargeId ?? ids.chargeId,
        created: now,
        currency,
        evidence: {},
        evidence_details: {
          due_by: o.dueBy === undefined ? now + 7 * 24 * 3600 : o.dueBy,
          has_evidence: false,
          past_due: false,
          submission_count: o.submissionCount ?? 0,
        },
        is_charge_refundable: false,
        livemode: false,
        metadata: {},
        payment_intent: null,
        reason: o.reason ?? 'fraudulent',
        status: o.status ?? 'needs_response',
      },
    },
  };
}
