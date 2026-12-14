import { z } from 'zod';

/**
 * Zod schemas for the parts of Stripe's event and dispute objects we read. Unknown fields are
 * kept (`loose`), because Stripe adds fields over time and we store the full payload anyway.
 * Field names follow Stripe's API reference for Event and Dispute objects.
 */

export const StripeEventSchema = z.looseObject({
  id: z.string().regex(/^evt_[A-Za-z0-9_]+$/),
  object: z.literal('event'),
  type: z.string().min(1),
  livemode: z.boolean(),
  created: z.number().int().nonnegative(),
  api_version: z.string().nullish(),
  data: z.looseObject({ object: z.looseObject({}) }),
});
export type StripeEvent = z.infer<typeof StripeEventSchema>;

const BalanceTransactionSchema = z.looseObject({
  currency: z.string(),
  fee: z.number(),
  fee_details: z
    .array(
      z.looseObject({
        amount: z.number(),
        currency: z.string(),
        description: z.string().nullish(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

export const StripeDisputeSchema = z.looseObject({
  id: z.string().regex(/^dp_[A-Za-z0-9]+$/),
  object: z.literal('dispute'),
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[a-zA-Z]{3}$/),
  // `charge` is an id, or the expanded Charge object.
  charge: z.union([z.string(), z.looseObject({ id: z.string() })]),
  reason: z.string(),
  status: z.string(),
  created: z.number().int().nonnegative(),
  evidence_details: z
    .looseObject({
      due_by: z.number().int().nullish(),
      submission_count: z.number().int().nonnegative().optional(),
    })
    .nullish(),
  balance_transactions: z.array(BalanceTransactionSchema).optional(),
});
export type StripeDispute = z.infer<typeof StripeDisputeSchema>;

export const DISPUTE_EVENT_TYPES = [
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
] as const;

export function isDisputeEventType(type: string): boolean {
  return (DISPUTE_EVENT_TYPES as readonly string[]).includes(type);
}

export function chargeId(d: StripeDispute): string {
  return typeof d.charge === 'string' ? d.charge : d.charge.id;
}
