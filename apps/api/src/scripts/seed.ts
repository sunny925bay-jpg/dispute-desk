/**
 * Demo data through the REAL code path (spec: "not by writing directly to tables"):
 *   1. signed Stripe test-mode webhooks over HTTP -> intake -> outbox -> worker -> ledger;
 *   2. then, as the admin, a note and a partial refund through the REST API.
 * Stable Stripe ids make it idempotent: running it again sends duplicates, which are no-ops.
 *
 *   API_URL=http://localhost:3000 STRIPE_WEBHOOK_SECRET=whsec_... \
 *   ADMIN_USERNAME=admin ADMIN_PASSWORD=... npm run seed -w @dispute-desk/api
 */
import { disputeEvent, type DisputeEventOptions } from '../stripe/fixtures.js';
import { sendSignedEvent } from '../stripe/send.js';

const HOUR = 3600;
const DAY = 24 * HOUR;

interface Case {
  key: string;
  amount: number;
  currency: string;
  reason: string;
  dueIn: number | null; // seconds from now; null = no deadline
  steps: DisputeEventOptions[];
  final: string;
}

/** A small, varied book of cases covering every state, three currencies and every urgency. */
const CASES: Case[] = [
  {
    key: 'a1',
    amount: 12_900,
    currency: 'usd',
    reason: 'fraudulent',
    dueIn: 3 * HOUR,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'a2',
    amount: 4_550,
    currency: 'usd',
    reason: 'product_not_received',
    dueIn: 30 * HOUR,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'a3',
    amount: 89_900,
    currency: 'usd',
    reason: 'subscription_canceled',
    dueIn: 5 * DAY,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'a4',
    amount: 2_500,
    currency: 'eur',
    reason: 'duplicate',
    dueIn: 12 * DAY,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'a5',
    amount: 15_000,
    currency: 'jpy',
    reason: 'credit_not_processed',
    dueIn: 2 * DAY,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'b1',
    amount: 7_000,
    currency: 'usd',
    reason: 'general',
    dueIn: null,
    steps: [],
    final: 'opened',
  },
  {
    key: 'c1',
    amount: 23_400,
    currency: 'usd',
    reason: 'fraudulent',
    dueIn: 4 * DAY,
    steps: [{ status: 'under_review', submissionCount: 1, counteredFee: 1_500 }],
    final: 'submitted',
  },
  {
    key: 'd1',
    amount: 6_000,
    currency: 'usd',
    reason: 'product_unacceptable',
    dueIn: 2 * DAY,
    steps: [
      { status: 'under_review', submissionCount: 1, counteredFee: 1_500 },
      { status: 'won', submissionCount: 1 },
    ],
    final: 'won',
  },
  {
    key: 'd2',
    amount: 3_300,
    currency: 'eur',
    reason: 'fraudulent',
    dueIn: 2 * DAY,
    steps: [
      { status: 'under_review', submissionCount: 1, counteredFee: 1_500 },
      { status: 'lost', submissionCount: 1 },
    ],
    final: 'lost',
  },
  {
    key: 'd3',
    amount: 9_900,
    currency: 'usd',
    reason: 'unrecognized',
    dueIn: 2 * DAY,
    steps: [{ status: 'lost', submissionCount: 0 }],
    final: 'expired',
  },
  {
    key: 'e1',
    amount: 1_999,
    currency: 'usd',
    reason: 'product_not_received',
    dueIn: 9 * DAY,
    steps: [],
    final: 'evidence_due',
  },
  {
    key: 'e2',
    amount: 54_000,
    currency: 'usd',
    reason: 'fraudulent',
    dueIn: 8 * HOUR,
    steps: [],
    final: 'evidence_due',
  },
];

export interface SeedOptions {
  baseUrl: string;
  secret: string;
  admin?: { username: string; password: string } | undefined;
  /** Distinguishes datasets (e.g. per e2e run); part of every Stripe id. */
  tag?: string;
  log?: (msg: string) => void;
}

export async function seedDemo(o: SeedOptions): Promise<{ cases: number; eventsSent: number }> {
  const log = o.log ?? (() => undefined);
  const tag = (o.tag ?? 'demo').replace(/[^A-Za-z0-9]/g, '');
  const now = Math.floor(Date.now() / 1000);
  let sent = 0;
  for (const c of CASES) {
    const base: DisputeEventOptions = {
      disputeId: `dp_seed${tag}${c.key}`,
      chargeId: `ch_seed${tag}${c.key}`,
      amount: c.amount,
      currency: c.currency,
      reason: c.reason,
      dueBy: c.dueIn === null ? 0 : now + c.dueIn,
      receivedFee: 1_500,
    };
    const events = [
      disputeEvent({
        ...base,
        eventId: `evt_seed${tag}${c.key}0`,
        type: 'charge.dispute.created',
        createdSec: now - 600,
      }),
      ...c.steps.map((s, i) =>
        disputeEvent({
          ...base,
          ...s,
          eventId: `evt_seed${tag}${c.key}${String(i + 1)}`,
          type:
            s.status === 'won' || s.status === 'lost'
              ? 'charge.dispute.closed'
              : 'charge.dispute.updated',
          createdSec: now - 600 + (i + 1) * 60,
        }),
      ),
    ];
    for (const e of events) {
      const r = await sendSignedEvent(o.baseUrl, o.secret, e);
      if (r.status !== 200)
        throw new Error(`webhook ${e.id} -> ${String(r.status)} ${JSON.stringify(r.body)}`);
      sent += 1;
    }
  }
  log(`sent ${String(sent)} signed webhooks for ${String(CASES.length)} cases`);

  if (o.admin) {
    const login = await fetch(new URL('/api/auth/login', o.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(o.admin),
    });
    if (!login.ok) throw new Error(`admin login failed: ${String(login.status)}`);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const { csrfToken } = (await login.json()) as { csrfToken: string };
    const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await fetch(new URL(path, o.baseUrl), {
        method,
        headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json: unknown = await res.json();
      if (res.status >= 300) {
        throw new Error(`${method} ${path} -> ${String(res.status)} ${JSON.stringify(json)}`);
      }
      return { status: res.status, json };
    };

    // Wait for the worker to apply every case (each reaches its final state).
    type Item = { id: number; stripeDisputeId: string; status: string; version: number };
    let items: Item[] = [];
    let settled = false;
    for (let i = 0; i < 120 && !settled; i++) {
      const r = await call('GET', `/api/disputes?q=dp_seed${tag}&limit=100`);
      items = (r.json as { items: Item[] }).items;
      const done = CASES.every((c) =>
        items.some((it) => it.stripeDisputeId === `dp_seed${tag}${c.key}` && it.status === c.final),
      );
      settled = done;
      if (!done) await new Promise((res) => setTimeout(res, 500));
    }
    if (!settled) {
      throw new Error(
        'seeded cases did not all reach their final states within 60 s; is the worker running?',
      );
    }
    const byKey = (k: string) => items.find((it) => it.stripeDisputeId === `dp_seed${tag}${k}`);
    const a3 = byKey('a3');
    const d1 = byKey('d1');
    if (!a3 || !d1) throw new Error('seeded cases did not all appear; is the worker running?');

    // A note and a partial refund through the API, once (skip if already present).
    const detail = (await call('GET', `/api/disputes/${String(a3.id)}`)).json as {
      timeline: { type: string }[];
      dispute: { version: number };
    };
    if (!detail.timeline.some((e) => e.type === 'note_added')) {
      await call('POST', `/api/disputes/${String(a3.id)}/notes`, {
        body: 'Customer says the subscription was cancelled in March. Asked support for the cancellation email.',
      });
    }
    if (!detail.timeline.some((e) => e.type === 'refund_issued')) {
      await call('POST', `/api/disputes/${String(a3.id)}/refunds`, {
        expectedVersion: detail.dispute.version,
        amountCents: 10_000,
        note: 'Goodwill: one unused month',
      });
    }
    log('added a note and a partial refund through the API');
  }
  return { cases: CASES.length, eventsSent: sent };
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error('STRIPE_WEBHOOK_SECRET is required');
    process.exit(1);
  }
  const admin =
    process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD
      ? { username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD }
      : undefined;
  seedDemo({
    baseUrl: process.env.API_URL ?? 'http://localhost:3000',
    secret,
    admin,
    tag: process.env.SEED_TAG ?? 'demo',
    log: (m) => {
      console.log(m);
    },
  }).then(
    (r) => {
      console.log(JSON.stringify(r));
    },
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
