import { context, TraceFlags, trace } from '@opentelemetry/api';
import { type DestinationStream, type Level, pino } from 'pino';
import { getRequestContext } from '@/shared/http/context/request-context.js';

export type Logger = pino.Logger;

type LoggerOptions = {
  level: Level | 'silent';
  service: string;
  /** Alternative destination (e.g. capture in tests). Defaults to stdout. */
  destination?: DestinationStream;
};

/**
 * The mixin injects the current request's `requestId` and `correlationId` (AsyncLocalStorage) into every
 * line, so the context never has to be passed around by hand; and, inside a sampled span, its `traceId` and
 * `spanId`, which lead from a log line to its trace.
 */
export function createLogger({ level, service, destination }: LoggerOptions): Logger {
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      mixin: () => ({ ...requestFields(), ...traceFields() }),
      redact: ['headers.authorization', 'headers.cookie', '*.headers.authorization', '*.headers.cookie'],
    },
    destination,
  );
}

function requestFields() {
  const request = getRequestContext();
  return request ? { requestId: request.requestId, correlationId: request.correlationId } : {};
}

function traceFields() {
  const spanContext = trace.getSpan(context.active())?.spanContext();
  if (!spanContext || !(spanContext.traceFlags & TraceFlags.SAMPLED)) return {};
  return { traceId: spanContext.traceId, spanId: spanContext.spanId };
}
