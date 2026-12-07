import { type Attributes, type Span, SpanStatusCode, type Tracer } from '@opentelemetry/api';

/**
 * Runs `fn` inside a child span of the active context, so spans opened inside it (and log lines, through
 * the logger mixin) belong to it. A throw marks the span as an error and is rethrown unchanged.
 */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  fn: (span: Span) => Promise<T>,
  attributes?: Attributes,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      recordError(span, err);
      throw err;
    } finally {
      span.end();
    }
  });
}

export function recordError(span: Span, err: unknown): void {
  span.recordException(err instanceof Error ? err : String(err));
  span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
}
