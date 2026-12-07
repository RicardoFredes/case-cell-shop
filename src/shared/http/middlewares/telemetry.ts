import { httpInstrumentationMiddleware } from '@hono/otel';
import type { MeterProvider, TracerProvider } from '@opentelemetry/api';
import type { MiddlewareHandler } from 'hono';

/** `http.route` of a request no route matched: one series for every unknown path. */
export const UNMATCHED_ROUTE = 'unmatched';

type HttpTelemetryOptions = {
  meterProvider: MeterProvider;
  tracerProvider: TracerProvider;
  serviceName: string;
  /** Paths left out of spans and metrics (e.g. the scrape itself). */
  ignorePaths: string[];
};

/**
 * Server span and `http.server.request.duration` per request, labelled with the route template, never the
 * real path: each distinct path would otherwise become a new series.
 */
export function httpTelemetry({
  meterProvider,
  tracerProvider,
  serviceName,
  ignorePaths,
}: HttpTelemetryOptions): MiddlewareHandler {
  const instrument = httpInstrumentationMiddleware({
    meterProvider,
    tracerProvider,
    serviceName,
    // Only the app-wide middlewares match a path no route serves; their pattern is the catch-all.
    getRoute: (c) => (c.req.routePath === '/*' ? UNMATCHED_ROUTE : undefined),
  });
  const ignored = new Set(ignorePaths);
  return (c, next) => (ignored.has(c.req.path) ? next() : instrument(c, next));
}
