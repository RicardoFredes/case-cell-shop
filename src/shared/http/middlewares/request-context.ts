import { randomUUID } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { runWithRequestContext } from '@/shared/http/context/request-context.js';

export const REQUEST_ID_HEADER = 'x-request-id';
export const CORRELATION_ID_HEADER = 'x-correlation-id';

// Accepts only short IDs without control characters, to prevent injection into logs and headers.
const SAFE_ID = /^[\w.:-]{1,128}$/;

function readId(value: string | undefined): string | undefined {
  return value && SAFE_ID.test(value) ? value : undefined;
}

/**
 * Reuses valid `x-request-id`/`x-correlation-id` sent by the client (or generates new ones), echoes both
 * in the response headers and exposes them through AsyncLocalStorage.
 */
export function requestContext(): MiddlewareHandler {
  return async (c, next) => {
    const requestId = readId(c.req.header(REQUEST_ID_HEADER)) ?? randomUUID();
    const correlationId = readId(c.req.header(CORRELATION_ID_HEADER)) ?? requestId;

    c.header(REQUEST_ID_HEADER, requestId);
    c.header(CORRELATION_ID_HEADER, correlationId);

    await runWithRequestContext({ requestId, correlationId }, next);
  };
}
