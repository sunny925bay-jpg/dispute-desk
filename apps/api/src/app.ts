import { randomUUID } from 'node:crypto';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type pg from 'pg';
import { errorBody } from './http/errors.js';
import { webhookRoutes } from './http/webhook-route.js';

export interface AppOptions {
  pool: pg.Pool;
  webhookSecret: string;
  logger?: FastifyServerOptions['logger'];
}

/** Build the HTTP app (no listening, no background jobs: see main.ts). */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Honour an incoming X-Request-Id (e.g. from a proxy), else generate one; echo it back.
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
  });
  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });

  app.setErrorHandler<FastifyError>((err, req, reply) => {
    const status =
      typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err }, 'unhandled error');
      return reply.code(500).send(errorBody('internal', 'internal server error', req.id));
    }
    const code =
      status === 413
        ? 'payload_too_large'
        : status === 415
          ? 'unsupported_media_type'
          : 'bad_request';
    return reply.code(status).send(errorBody(code, err.message, req.id));
  });
  app.setNotFoundHandler((req, reply) => {
    void reply
      .code(404)
      .send(errorBody('not_found', `no route for ${req.method} ${req.url}`, req.id));
  });

  await app.register(webhookRoutes, { pool: opts.pool, webhookSecret: opts.webhookSecret });
  return app;
}
