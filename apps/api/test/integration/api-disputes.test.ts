import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DisputeDetail, DisputeSummary } from '../../src/disputes/queries.js';
import { testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { disputeViaWebhook } from '../support/deliver.js';
import { as, signIn, type Session } from '../support/session.js';

const db = useTestDatabase();

type Page = { items: DisputeSummary[]; nextCursor: string | null };

describe('GET /api/disputes and /api/disputes/:id', () => {
  let app: FastifyInstance;
  let s: Session;
  const created: number[] = [];
  let special: { id: number; stripeDisputeId: string };

  beforeAll(async () => {
    app = await testApp(db.pool);
    s = await signIn(app, db.pool);
    // 25 cases through the real webhook path, in a mix of states.
    for (let i = 0; i < 25; i++) {
      const then =
        i % 5 === 0
          ? [{ status: 'under_review', submissionCount: 1 }]
          : i % 7 === 0
            ? [{ status: 'lost', submissionCount: 0 }]
            : [];
      created.push(
        (
          await disputeViaWebhook(db.pool, {
            reason: i % 2 ? 'fraudulent' : 'product_not_received',
            then,
          })
        ).id,
      );
    }
    special = await disputeViaWebhook(db.pool, { reason: 'credit_not_processed', amount: 12_345 });
    created.push(special.id);
  });
  afterAll(async () => {
    await app.close();
  });

  const get = (url: string) => as(app, s)('GET', url);

  it('lists newest first with a default page size of 20 and a cursor', async () => {
    const res = await get('/api/disputes');
    expect(res.statusCode).toBe(200);
    const page = res.json<Page>();
    expect(page.items).toHaveLength(20);
    expect(page.items[0]?.id).toBe(special.id);
    const ids = page.items.map((d) => d.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(page.items[0]).toMatchObject({
      stripeDisputeId: special.stripeDisputeId,
      amount: { amountCents: 12_345, currency: 'USD' },
      status: 'evidence_due',
      version: expect.any(Number) as number,
    });
  });

  it('walks every page exactly once with no duplicates or gaps, even if a case is added mid-walk', async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/disputes?limit=7${cursor ? `&cursor=${cursor}` : ''}`;
      const page: Page = (await get(url)).json<Page>();
      seen.push(...page.items.map((d) => d.id));
      cursor = page.nextCursor;
      if (pages === 0) await disputeViaWebhook(db.pool); // a new case arrives between pages
      pages += 1;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort((a, b) => a - b)).toEqual([...created].sort((a, b) => a - b));
    expect(pages).toBe(4); // 26 cases / 7 per page
  });

  it('filters by one or several statuses', async () => {
    const one = (await get('/api/disputes?status=submitted&limit=100')).json<Page>();
    expect(one.items.length).toBeGreaterThan(0);
    expect(one.items.every((d) => d.status === 'submitted')).toBe(true);
    const two = (await get('/api/disputes?status=submitted,expired&limit=100')).json<Page>();
    expect(new Set(two.items.map((d) => d.status))).toEqual(new Set(['submitted', 'expired']));
  });

  it('searches Stripe ids and reason, case-insensitively, treating % and _ literally', async () => {
    const byId = (
      await get(`/api/disputes?q=${special.stripeDisputeId.slice(3, 15).toUpperCase()}`)
    ).json<Page>();
    expect(byId.items.map((d) => d.id)).toEqual([special.id]);
    const byReason = (await get('/api/disputes?q=credit_not')).json<Page>();
    expect(byReason.items.map((d) => d.id)).toEqual([special.id]);
    expect((await get('/api/disputes?q=%25')).json<Page>().items).toEqual([]); // "%" is not a wildcard
  });

  it.each([
    ['/api/disputes?status=bogus', 'status'],
    ['/api/disputes?limit=0', 'limit'],
    ['/api/disputes?limit=101', 'limit'],
    ['/api/disputes?sort=amount', ''],
  ])('rejects %s with 400 validation_failed', async (url) => {
    const res = await get(url);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string; details: unknown[] } }>().error.code).toBe(
      'validation_failed',
    );
  });

  it('a corrupted cursor is a 400, not a silent restart from page 1', async () => {
    const res = await get('/api/disputes?cursor=not-a-cursor');
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('invalid_cursor');
  });

  it.each(['1e0', '0x1', '01', '-1', '1.0', '99999999999999999'])(
    'rejects case id %j with 400',
    async (id) => {
      expect((await get(`/api/disputes/${id}`)).statusCode).toBe(400);
    },
  );

  it('a search containing NUL is a 400, not a 500', async () => {
    expect((await get('/api/disputes?q=a%00')).statusCode).toBe(400);
  });

  it('returns the case with timeline, ledger entries, refundable amount and allowed actions', async () => {
    const res = await get(`/api/disputes/${special.id}`);
    expect(res.statusCode).toBe(200);
    const d = res.json<DisputeDetail>();
    expect(d.dispute.id).toBe(special.id);
    expect(d.timeline.map((e) => `${e.type}:${e.toStatus ?? ''}`)).toEqual([
      'created:opened',
      'status_changed:evidence_due',
    ]);
    expect(d.timeline[0]).toMatchObject({
      actorType: 'stripe_webhook',
      cause: expect.stringMatching(/^evt_/) as string,
    });
    expect(d.ledger).toHaveLength(1);
    expect(d.ledger[0]?.kind).toBe('dispute_opened');
    expect(d.ledger[0]?.postings.reduce((a, p) => a + p.amountCents, 0)).toBe(0);
    expect(d.refundable).toEqual({ amountCents: 12_345, currency: 'USD' });
    expect(d.allowedActions).toEqual({ submitEvidence: true, refund: true });
  });

  it('404s an unknown case and 400s a malformed id', async () => {
    expect((await get('/api/disputes/999999')).statusCode).toBe(404);
    expect((await get('/api/disputes/abc')).statusCode).toBe(400);
  });
});
