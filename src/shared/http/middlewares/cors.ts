import type { MiddlewareHandler } from 'hono';
import { cors as honoCors } from 'hono/cors';
import { CORRELATION_ID_HEADER, REQUEST_ID_HEADER } from './request-context.js';

/** Request headers a browser may send cross-origin, beyond the CORS-safelisted ones. */
const ALLOWED_HEADERS = ['Content-Type', 'Idempotency-Key', REQUEST_ID_HEADER, CORRELATION_ID_HEADER];

/** Response headers browser JavaScript may read cross-origin (by default it only sees the safelisted ones). */
const EXPOSED_HEADERS = [
  'Age',
  'Cache-Status',
  'Server-Timing',
  'Location',
  'Retry-After',
  REQUEST_ID_HEADER,
  CORRELATION_ID_HEADER,
];

/** Seconds a browser may reuse a preflight answer. */
const PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * CORS for the origins in `allowedOrigins` (`*` allows any). Also sends `Timing-Allow-Origin`, without which
 * the browser hides the `Server-Timing` durations from a page on another origin.
 */
export function cors(
  allowedOrigins: string[],
  { methods = ['GET', 'POST', 'OPTIONS'] }: { methods?: string[] } = {},
): MiddlewareHandler {
  const anyOrigin = allowedOrigins.includes('*');
  const corsMiddleware = honoCors({
    origin: anyOrigin ? '*' : allowedOrigins,
    allowMethods: methods,
    allowHeaders: ALLOWED_HEADERS,
    exposeHeaders: EXPOSED_HEADERS,
    maxAge: PREFLIGHT_MAX_AGE_SECONDS,
  });

  return async (c, next) => {
    const origin = c.req.header('origin');
    const timingOrigin = anyOrigin ? '*' : origin && allowedOrigins.includes(origin) ? origin : undefined;
    const preflight = await corsMiddleware(c, next);
    if (preflight) return preflight;
    if (timingOrigin) c.header('Timing-Allow-Origin', timingOrigin);
  };
}
