import type { FastifyReply } from 'fastify';

/**
 * The one error shape every endpoint returns:
 *   { "error": { "code": "conflict", "message": "...", "requestId": "...", "details": [...] } }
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
