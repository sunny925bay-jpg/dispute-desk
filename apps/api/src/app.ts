import { randomUUID } from 'node:crypto';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type pg from 'pg';
import {
  InvalidCursorError,
  NotFoundError,
  RefundError,
  VersionConflictError,
} from './disputes/errors.js';
import type { FeeDefaults } from './ledger/fees.js';
import { MissingFeeDefaultError } from './ledger/fees.js';
import { apiRoutes } from './http/api-routes.js';
import { authRoutes, registerAuth } from './http/auth.js';
import type { CookieOptions } from './http/cookies.js';
import { HttpError, errorBody, toHttpError } from './http/errors.js';
import { opsRoutes } from './http/ops-routes.js';
import { webhookRoutes } from './http/webhook-route.js';

export interface AppOptions {
  pool: pg.Pool;
  webhookSecret: string;
  feeDefaults?: FeeDefaults;
  cookie?: Omit<CookieOptions, 'maxAgeSec'>;
  logger?: FastifyServerOptions['logger'];
  isShuttingDown?: () => boolean;
  /**
   * Number of trusted reverse-proxy hops in front of the app (Render: 1). Without it, req.ip is
   * the proxy's address and the login brake would key every client together (ADR-016).
   */
  trustProxyHops?: number;
}

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

function mapDomainError(err: unknown): HttpError | undefined {
  if (err instanceof NotFoundError) return new HttpError(404, 'not_found', err.message);
  if (err instanceof InvalidCursorError) return new HttpError(400, 'invalid_cursor', err.message);
  if (err instanceof VersionConflictError) {
    return new HttpError(
      409,
      'version_conflict',
      'this case was changed by someone else; reload and try again',
      {
        expectedVersion: err.expectedVersion,
        currentVersion: err.currentVersion,
      },
    );
  }
  if (err instanceof RefundError) return new HttpError(422, err.code, err.message);
  if (err instanceof MissingFeeDefaultError)
    return new HttpError(422, 'fee_default_missing', err.message);
  return toHttpError(err);
}

/** Build the HTTP app (no listening, no background jobs: see main.ts). */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Trust exactly N proxy hops (closest first); never a client-supplied X-Forwarded-For.
    trustProxy: (_addr: string, hop: number) => hop < (opts.trustProxyHops ?? 0),
    // Honour a well-formed incoming X-Request-Id (e.g. from a proxy), else generate one.
    // Validated so a client cannot inject arbitrary text into our logs.
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      const v = Array.isArray(h) ? h[0] : h;
      return v && REQUEST_ID.test(v) ? v : randomUUID();
    },
  });
  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });

  app.setErrorHandler<FastifyError>((err, req, reply) => {
    const known = mapDomainError(err);
    if (known) {
      return reply
        .code(known.status)
        .send(errorBody(known.code, known.message, req.id, known.details));
    }
    // Fastify's own 4xx errors (bad JSON, body too large, unsupported media type).
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      const code =
        err.statusCode === 413
          ? 'payload_too_large'
          : err.statusCode === 415
            ? 'unsupported_media_type'
            : 'bad_request';
      return reply.code(err.statusCode).send(errorBody(code, err.message, req.id));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errorBody('internal', 'internal server error', req.id));
  });
  app.setNotFoundHandler((req, reply) => {
    void reply
      .code(404)
      .send(
        errorBody('not_found', `no route for ${req.method} ${req.url.split('?')[0] ?? ''}`, req.id),
      );
  });

  opsRoutes(app, { pool: opts.pool, isShuttingDown: opts.isShuttingDown ?? (() => false) });
  await app.register(webhookRoutes, { pool: opts.pool, webhookSecret: opts.webhookSecret });
  await app.register((api, _o, done) => {
    const authOpts = {
      pool: opts.pool,
      cookie: opts.cookie ?? { secure: false, sameSite: 'Lax' as const },
    };
    registerAuth(api, authOpts);
    authRoutes(api, authOpts);
    apiRoutes(api, { pool: opts.pool, feeDefaults: opts.feeDefaults ?? {} });
    done();
  });
  return app;
}
