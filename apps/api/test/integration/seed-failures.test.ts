import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../src/scripts/seed.js';

/**
 * Phase 6 review finding: the seed script must not report success when the API refuses
 * something. A stub API stands in for the real one so each failure can be forced.
 */
describe('seed script fails loudly', () => {
  let stub: FastifyInstance | undefined;
  afterEach(async () => {
    await stub?.close();
  });

  async function startStub(handlers: {
    webhook?: number;
    refundStatus?: number;
    disputesStatus?: 'final' | 'stuck';
  }): Promise<string> {
    const app = Fastify();
    app.post('/webhooks/stripe', (_req, reply) =>
      reply.code(handlers.webhook ?? 200).send({ received: true, duplicate: false }),
    );
    app.post('/api/auth/login', (_req, reply) =>
      reply.header('set-cookie', 'dd_session=x; Path=/').send({ csrfToken: 't' }),
    );
    app.get('/api/disputes', () => ({
      items: ['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'c1', 'd1', 'd2', 'd3', 'e1', 'e2'].map(
        (k, i) => ({
          id: i + 1,
          stripeDisputeId: `dp_seedfail${k}`,
          status:
            handlers.disputesStatus === 'stuck'
              ? 'opened'
              : ((
                  { b1: 'opened', c1: 'submitted', d1: 'won', d2: 'lost', d3: 'expired' } as Record<
                    string,
                    string
                  >
                )[k] ?? 'evidence_due'),
          version: 1,
        }),
      ),
    }));
    app.get('/api/disputes/:id', () => ({ timeline: [], dispute: { version: 1 } }));
    app.post('/api/disputes/:id/notes', (_req, reply) => reply.code(201).send({ id: 1 }));
    app.post('/api/disputes/:id/refunds', (_req, reply) =>
      reply
        .code(handlers.refundStatus ?? 201)
        .send(handlers.refundStatus ? { error: { code: 'x' } } : {}),
    );
    stub = app;
    return app.listen({ port: 0, host: '127.0.0.1' });
  }

  const admin = { username: 'a', password: 'b' };

  it('throws when a webhook is not accepted', async () => {
    const url = await startStub({ webhook: 500 });
    await expect(seedDemo({ baseUrl: url, secret: 'whsec_x', tag: 'fail' })).rejects.toThrow(
      /-> 500/,
    );
  });

  it('throws when the refund API call fails, instead of claiming success', async () => {
    const url = await startStub({ refundStatus: 409 });
    await expect(seedDemo({ baseUrl: url, secret: 'whsec_x', admin, tag: 'fail' })).rejects.toThrow(
      /refunds -> 409/,
    );
  });

  it('throws when the cases never reach their final states', async () => {
    const url = await startStub({ disputesStatus: 'stuck' });
    await expect(seedDemo({ baseUrl: url, secret: 'whsec_x', admin, tag: 'fail' })).rejects.toThrow(
      /did not all reach their final states/,
    );
  }, 90_000);
});
