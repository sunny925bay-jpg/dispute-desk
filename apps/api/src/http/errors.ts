import type { FastifyReply } from 'fastify';
import { ZodError } from 'zod';

/**
 * The one error shape every endpoint returns:
 *   { "error": { "code": "version_conflict", "message": "...", "requestId": "...", "details": ... } }
 */
export interface ErrorBody {
  error: { code: string; message: string; requestId: string; details?: unknown };
}

export function errorBody(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
): ErrorBody {
  return { error: { code, message, requestId, ...(details === undefined ? {} : { details }) } };
}

export function sendError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): FastifyReply {
  return reply.code(status).send(errorBody(code, message, reply.request.id, details));
}

/** A deliberate, client-facing error thrown from route handlers. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

/**
 * Map known errors to HTTP. Database rule violations become 4xx with a stable code; anything
 * unknown is a 500 whose message is NOT echoed to the client (it is logged with the request id).
 */
export function toHttpError(err: unknown): HttpError | undefined {
  if (err instanceof HttpError) return err;
  if (err instanceof ZodError) {
    return new HttpError(
      400,
      'validation_failed',
      'request validation failed',
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  const code = pgCode(err);
  if (code === undefined) return undefined;
  switch (code) {
    case 'DD001':
      return new HttpError(
        422,
        'illegal_transition',
        "that action is not allowed in the case's current state",
      );
    case 'DD006':
      return new HttpError(
        422,
        'refund_exceeds_remaining',
        'refund exceeds the remaining refundable amount',
      );
    case 'DD004':
      return new HttpError(422, 'ledger_rule_violation', 'the ledger rejected this change');
    case '23505':
      return new HttpError(409, 'conflict', 'a conflicting change was already recorded');
    default:
      return undefined;
  }
}
