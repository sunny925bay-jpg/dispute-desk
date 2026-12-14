import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DisputeDetail } from '../../src/disputes/queries.js';
import { TEST_FEES, TEST_SECRET } from '../support/app.js';
import { buildApp } from '../../src/app.js';
import { useTestDatabase } from '../support/db.js';
import { disputeViaWebhook } from '../support/deliver.js';
import { disputeBalances } from '../support/fixtures.js';
import { as, signIn, type Session } from '../support/session.js';

const db = useTestDatabase();

describe('case actions: notes, mark submitted, partial refund, optimistic concurrency', () => {
  let app: FastifyInstance;
  let s: Session;
  beforeAll(async () => {
    app = await buildApp({ pool: db.pool, webhookSecret: TEST_SECRET, feeDefaults: TEST_FEES });
    s = await signIn(app, db.pool);
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (method: 'GET' | 'POST', url: string, body?: unknown) =>
    as(app, s)(method, url, body);
  const detail = async (id: number) =>
    (await call('GET', `/api/disputes/${id}`)).json<DisputeDetail>();
  const code = (res: Awaited<ReturnType<typeof call>>) =>
    res.json<{ error: { code: string } }>().error.code;

  it('adds an internal note attributed to the signed-in agent', async () => {
    const { id } = await disputeViaWebhook(db.pool);
    const res = await call('POST', `/api/disputes/${id}/notes`, {
      body: '  Called the customer.  ',
    });
    expect(res.statusCode).toBe(201);
    const note = (await detail(id)).timeline.at(-1);
    expect(note).toMatchObject({
      type: 'note_added',
      actorType: 'agent',
      actorId: 'admin',
      data: { body: 'Called the customer.' },
    });
    expect((await call('POST', `/api/disputes/${id}/notes`, { body: '' })).statusCode).toBe(400);
  });

  it('mark submitted: legal from evidence_due, posts the countered fee, bumps the version', async () => {
    const { id } = await disputeViaWebhook(db.pool, { amount: 10_000 });
    const before = await detail(id);
    const res = await call('POST', `/api/disputes/${id}/submit-evidence`, {
      expectedVersion: before.dispute.version,
    });
    expect(res.statusCode).toBe(200);
    const after = res.json<DisputeDetail>();
    expect(after.dispute.status).toBe('submitted');
    expect(after.dispute.version).toBe(before.dispute.version + 1);
    expect(after.allowedActions.submitEvidence).toBe(false);
    expect(after.ledger.at(-1)?.description).toContain('countered fee source: configured_default');
    expect((await disputeBalances(db.pool, id)).dispute_fees).toBe(3_000); // received + countered
    expect(after.timeline.at(-1)).toMatchObject({
      toStatus: 'submitted',
      actorType: 'agent',
      actorId: 'admin',
    });
  });

  it('a stale version gets 409 with the current version, and changes nothing', async () => {
    const { id } = await disputeViaWebhook(db.pool);
    const v = (await detail(id)).dispute.version;
    await call('POST', `/api/disputes/${id}/notes`, { body: 'notes do not bump the version' });
    await call('POST', `/api/disputes/${id}/refunds`, {
      expectedVersion: v,
      amountCents: 100,
      note: 'goodwill',
    });
    const res = await call('POST', `/api/disputes/${id}/submit-evidence`, { expectedVersion: v });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: { code: 'version_conflict', details: { expectedVersion: v, currentVersion: v + 1 } },
    });
    expect((await detail(id)).dispute.status).toBe('evidence_due');
  });

  it('two agents submitting the same version at once: exactly one wins, the other gets 409', async () => {
    const { id } = await disputeViaWebhook(db.pool);
    const v = (await detail(id)).dispute.version;
    const [a, b] = await Promise.all([
      call('POST', `/api/disputes/${id}/submit-evidence`, { expectedVersion: v }),
      call('POST', `/api/disputes/${id}/submit-evidence`, { expectedVersion: v }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await disputeBalances(db.pool, id)).dispute_fees).toBe(3_000); // countered fee once
  });

  it('mark submitted is refused (422) where the state machine forbids it', async () => {
    const opened = await disputeViaWebhook(db.pool, { dueBy: 0 }); // no deadline -> opened
    const r1 = await call('POST', `/api/disputes/${opened.id}/submit-evidence`, {
      expectedVersion: (await detail(opened.id)).dispute.version,
    });
    expect(r1.statusCode).toBe(422);
    expect(code(r1)).toBe('illegal_transition');
    expect((await detail(opened.id)).allowedActions.submitEvidence).toBe(false);
  });

  it('partial refunds reduce the refundable amount, cannot exceed it, and stop at zero', async () => {
    const { id } = await disputeViaWebhook(db.pool, { amount: 1_000 });
    let d = await detail(id);
    let res = await call('POST', `/api/disputes/${id}/refunds`, {
      expectedVersion: d.dispute.version,
      amountCents: 400,
      note: 'goodwill',
    });
    expect(res.statusCode).toBe(201);
    d = res.json<DisputeDetail>();
    expect(d.refunded).toEqual({ amountCents: 400, currency: 'USD' });
    expect(d.refundable).toEqual({ amountCents: 600, currency: 'USD' });
    expect(d.ledger.at(-1)).toMatchObject({ kind: 'partial_refund' });
    expect(d.timeline.at(-1)).toMatchObject({
      type: 'refund_issued',
      actorType: 'agent',
      actorId: 'admin',
      data: { amountCents: 400, currency: 'USD', note: 'goodwill' },
    });

    res = await call('POST', `/api/disputes/${id}/refunds`, {
      expectedVersion: d.dispute.version,
      amountCents: 601,
      note: 'too much',
    });
    expect(res.statusCode).toBe(422);
    expect(code(res)).toBe('refund_exceeds_remaining');

    res = await call('POST', `/api/disputes/${id}/refunds`, {
      expectedVersion: d.dispute.version,
      amountCents: 600,
      note: 'rest',
    });
    expect(res.statusCode).toBe(201);
    d = res.json<DisputeDetail>();
    expect(d.refundable.amountCents).toBe(0);
    expect(d.allowedActions.refund).toBe(false);
    expect(await disputeBalances(db.pool, id)).toMatchObject({
      customer_refunds: 1_000,
      disputed_funds_held: 1_000,
    });
  });

  it('refunds are refused on a lost or expired case', async () => {
    const { id } = await disputeViaWebhook(db.pool, {
      then: [{ status: 'lost', submissionCount: 0 }],
    });
    const d = await detail(id);
    expect(d.dispute.status).toBe('expired');
    expect(d.allowedActions.refund).toBe(false);
    const res = await call('POST', `/api/disputes/${id}/refunds`, {
      expectedVersion: d.dispute.version,
      amountCents: 1,
      note: 'x',
    });
    expect(res.statusCode).toBe(422);
    expect(code(res)).toBe('refund_not_allowed');
  });

  it.each([
    [{ amountCents: 0, note: 'x' }],
    [{ amountCents: 1.5, note: 'x' }],
    [{ amountCents: -5, note: 'x' }],
    [{ amountCents: 5 }],
    [{ amountCents: '5', note: 'x' }],
  ])('validates refund body %j', async (body) => {
    const { id } = await disputeViaWebhook(db.pool);
    const res = await call('POST', `/api/disputes/${id}/refunds`, { expectedVersion: 1, ...body });
    expect(res.statusCode).toBe(400);
  });

  it('notes and refund reasons containing NUL are 400s, not 500s', async () => {
    const { id } = await disputeViaWebhook(db.pool);
    const v = (await detail(id)).dispute.version;
    expect((await call('POST', `/api/disputes/${id}/notes`, { body: 'a\u0000b' })).statusCode).toBe(
      400,
    );
    expect(
      (
        await call('POST', `/api/disputes/${id}/refunds`, {
          expectedVersion: v,
          amountCents: 1,
          note: 'a\u0000b',
        })
      ).statusCode,
    ).toBe(400);
  });
});
