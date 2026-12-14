import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disputeEvent } from '../../src/stripe/fixtures.js';
import { TEST_SECRET, count, postEvent, testApp } from '../support/app.js';
import { useTestDatabase } from '../support/db.js';
import { SQLSTATE, expectPgError } from '../support/pg-errors.js';

const db = useTestDatabase();

describe('POST /webhooks/stripe (intake)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp(db.pool);
  });
  afterAll(async () => {
    await app.close();
  });

  const eventsFor = (id: string) =>
    count(db.pool, 'webhook_events WHERE stripe_event_id = $1', [id]);
  const outboxFor = (id: string) =>
    count(
      db.pool,
      'outbox o JOIN webhook_events w ON w.id = o.aggregate_id WHERE w.stripe_event_id = $1',
      [id],
    );

  it('stores a verified event and its outbox row, and returns 200', async () => {
    const event = disputeEvent();
    const res = await postEvent(app, event);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: false });
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
    expect(await eventsFor(event.id)).toBe(1);
    expect(await outboxFor(event.id)).toBe(1);
    const { rows } = await db.pool.query<{ payload: unknown; processed_at: Date | null }>(
      'SELECT payload, processed_at FROM webhook_events WHERE stripe_event_id = $1',
      [event.id],
    );
    expect(rows[0]?.payload).toEqual(event);
    expect(rows[0]?.processed_at).toBeNull();
  });

  it('a replayed event is a no-op that still returns 200', async () => {
    const event = disputeEvent();
    expect((await postEvent(app, event)).json()).toEqual({ received: true, duplicate: false });
    for (let i = 0; i < 3; i++) {
      const res = await postEvent(app, event);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true, duplicate: true });
    }
    expect(await eventsFor(event.id)).toBe(1);
    expect(await outboxFor(event.id)).toBe(1);
  });

  it('the same event id with a different body is still a duplicate: the first copy wins', async () => {
    const event = disputeEvent();
    await postEvent(app, event);
    const altered = { ...event, type: 'charge.dispute.closed' };
    expect((await postEvent(app, altered)).json()).toEqual({ received: true, duplicate: true });
    const { rows } = await db.pool.query<{ type: string }>(
      'SELECT type FROM webhook_events WHERE stripe_event_id = $1',
      [event.id],
    );
    expect(rows[0]?.type).toBe('charge.dispute.created');
  });

  it.each([
    ['a wrong secret', { secret: 'whsec_wrong' }],
    ['a malformed header', { signature: 'nonsense' }],
    ['a stale timestamp', { timestampSec: Math.floor(Date.now() / 1000) - 3600 }],
  ])('rejects %s with 400 and stores nothing', async (_label, opts) => {
    const event = disputeEvent();
    const res = await postEvent(app, event, opts);
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: { code: string; message: string; requestId: string } }>();
    expect(body.error.code).toBe('invalid_signature');
    expect(body.error.message).toMatch(/signature verification failed/);
    expect(body.error.requestId).toBe(res.headers['x-request-id']);
    expect(await eventsFor(event.id)).toBe(0);
  });

  it('rejects a body altered after signing', async () => {
    const event = disputeEvent();
    const raw = JSON.stringify(event);
    const { signStripePayload } = await import('../../src/stripe/signature.js');
    const signature = signStripePayload(raw, TEST_SECRET, Math.floor(Date.now() / 1000));
    const res = await postEvent(app, event, {
      rawBody: raw.replace('"amount":4200', '"amount":1'),
      signature,
    });
    expect(res.statusCode).toBe(400);
    expect(await eventsFor(event.id)).toBe(0);
  });

  it('rejects a correctly signed non-JSON body and a non-event body', async () => {
    expect((await postEvent(app, null, { rawBody: 'not json' })).json()).toMatchObject({
      error: { code: 'invalid_json' },
    });
    expect((await postEvent(app, { hello: 'world' })).json()).toMatchObject({
      error: { code: 'invalid_event' },
    });
  });

  it('rejects live-mode events (test mode only) and stores nothing', async () => {
    const event = { ...disputeEvent(), livemode: true };
    const res = await postEvent(app, event);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'live_mode_rejected' } });
    expect(await eventsFor(event.id)).toBe(0);
  });

  it('records but does not queue event types it does not handle', async () => {
    const event = { ...disputeEvent(), type: 'charge.succeeded' };
    expect((await postEvent(app, event)).statusCode).toBe(200);
    expect(await eventsFor(event.id)).toBe(1);
    expect(await outboxFor(event.id)).toBe(0);
    expect(
      await count(
        db.pool,
        'webhook_events WHERE stripe_event_id = $1 AND processed_at IS NOT NULL',
        [event.id],
      ),
    ).toBe(1);
  });

  it('writes the event and its outbox row in ONE transaction: if the outbox insert fails, neither is kept', async () => {
    // This test file owns its database, so it can sabotage outbox inserts temporarily.
    await db.pool.query(`
      CREATE FUNCTION test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated outbox failure'; END $$;
      CREATE TRIGGER test_fail_outbox BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION test_fail_outbox();`);
    const event = disputeEvent();
    try {
      const res = await postEvent(app, event);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: { code: 'internal' } });
      expect(await eventsFor(event.id)).toBe(0);
    } finally {
      await db.pool.query(
        'DROP TRIGGER test_fail_outbox ON outbox; DROP FUNCTION test_fail_outbox();',
      );
    }
    // Stripe retries a 500; the retry now succeeds and is NOT treated as a duplicate.
    expect((await postEvent(app, event)).json()).toEqual({ received: true, duplicate: false });
    expect(await outboxFor(event.id)).toBe(1);
  });

  it('a signed payload containing U+0000 is stored (as U+FFFD) instead of failing forever', async () => {
    const event = disputeEvent({ reason: 'fraud\u0000ulent' });
    const res = await postEvent(app, event);
    expect(res.statusCode).toBe(200);
    const { rows } = await db.pool.query<{ reason: string }>(
      "SELECT payload->'data'->'object'->>'reason' AS reason FROM webhook_events WHERE stripe_event_id = $1",
      [event.id],
    );
    expect(rows[0]?.reason).toBe('fraud\uFFFDulent');
  });

  it('an oversized body is rejected with 413 payload_too_large', async () => {
    const res = await postEvent(app, null, {
      rawBody: JSON.stringify({ pad: 'x'.repeat(1_100_000) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('payload_too_large');
  });

  it('stored payloads are immutable (only processed_at may change)', async () => {
    const event = disputeEvent();
    await postEvent(app, event);
    await expectPgError(
      db.pool.query(`UPDATE webhook_events SET payload = '{}' WHERE stripe_event_id = $1`, [
        event.id,
      ]),
      SQLSTATE.immutable,
    );
    await expectPgError(
      db.pool.query('DELETE FROM webhook_events WHERE stripe_event_id = $1', [event.id]),
      SQLSTATE.immutable,
    );
    await db.pool.query(
      'UPDATE webhook_events SET processed_at = now() WHERE stripe_event_id = $1',
      [event.id],
    );
  });

  it('the database itself refuses a live-mode row', async () => {
    await expectPgError(
      db.pool.query(
        `INSERT INTO webhook_events (stripe_event_id, type, livemode, stripe_created_at, payload)
         VALUES ('evt_live1', 'x', true, now(), '{}')`,
      ),
      SQLSTATE.checkViolation,
    );
  });
});
