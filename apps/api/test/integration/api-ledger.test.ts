import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeEventSchema } from '../../src/stripe/events.js';
import { disputeEvent } from '../../src/stripe/fixtures.js';
import { recordStripeEvent } from '../../src/webhooks/intake.js';
import { drainOutbox, testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { disputeViaWebhook } from '../support/deliver.js';
import { as, signIn, type Session } from '../support/session.js';

const db = useTestDatabase();

interface TB {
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

describe('GET /api/ledger/trial-balance and GET /api/admin/dead-letters', () => {
  let app: FastifyInstance;
  let s: Session;
  beforeAll(async () => {
    app = await testApp(db.pool);
    s = await signIn(app, db.pool);
  });
  afterAll(async () => {
    await app.close();
  });

  it('both require a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/ledger/trial-balance' })).statusCode).toBe(
      401,
    );
    expect((await app.inject({ method: 'GET', url: '/api/admin/dead-letters' })).statusCode).toBe(
      401,
    );
  });

  it('an empty ledger is trivially balanced', async () => {
    expect((await as(app, s)('GET', '/api/ledger/trial-balance')).json<TB>()).toEqual({
      rows: [],
      totals: [],
      balanced: true,
    });
  });

  it('nets to zero per currency across every kind of entry, with exact totals', async () => {
    await disputeViaWebhook(db.pool, { amount: 10_000, currency: 'usd', receivedFee: 1_500 }); // open
    await disputeViaWebhook(db.pool, {
      amount: 5_000,
      currency: 'usd',
      receivedFee: 1_500,
      then: [
        { status: 'under_review', submissionCount: 1, counteredFee: 1_500 },
        { status: 'won', submissionCount: 1 },
      ],
    });
    await disputeViaWebhook(db.pool, {
      amount: 7_000,
      currency: 'eur',
      receivedFee: 1_500,
      then: [{ status: 'lost' }],
    });
    await disputeViaWebhook(db.pool, { amount: 3_000, currency: 'jpy', receivedFee: null });

    const tb = (await as(app, s)('GET', '/api/ledger/trial-balance')).json<TB>();
    expect(tb.balanced).toBe(true);
    expect(tb.totals.map((t) => t.currency).sort()).toEqual(['EUR', 'JPY', 'USD']);
    for (const t of tb.totals) {
      expect(t.netCents).toBe(0);
      expect(t.debitCents).toBe(t.creditCents);
    }
    const usd = (code: string) =>
      tb.rows.find((r) => r.currency === 'USD' && r.accountCode === code);
    // USD: open 10000 held; won case released 5000 held; fees: 1500 + 1500 (+1500 countered, returned)
    expect(usd('disputed_funds_held')).toMatchObject({
      debitCents: 15_000,
      creditCents: 5_000,
      netCents: 10_000,
    });
    expect(usd('dispute_fees')).toMatchObject({
      debitCents: 4_500,
      creditCents: 1_500,
      netCents: 3_000,
    });
    const eurLoss = tb.rows.find((r) => r.currency === 'EUR' && r.accountCode === 'dispute_losses');
    expect(eurLoss?.netCents).toBe(7_000);
    const jpyFees = tb.rows.find((r) => r.currency === 'JPY' && r.accountCode === 'dispute_fees');
    expect(jpyFees?.netCents).toBe(2_000); // configured default for JPY
  });

  it('lists dead-lettered events with their errors', async () => {
    const poison = disputeEvent({ currency: 'huf' }); // unsupported currency: dead-lettered at once
    await recordStripeEvent(db.pool, StripeEventSchema.parse(poison), poison);
    await drainOutbox(db.pool);
    const res = await as(app, s)('GET', '/api/admin/dead-letters');
    expect(res.statusCode).toBe(200);
    const items = res.json<{
      items: { stripeEventId: string; lastError: string; attempts: number }[];
    }>().items;
    expect(items.find((i) => i.stripeEventId === poison.id)).toMatchObject({
      attempts: 1,
      lastError: expect.stringMatching(/HUF is not supported/) as string,
    });
  });
});
