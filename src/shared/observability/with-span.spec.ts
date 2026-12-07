import { SpanStatusCode } from '@opentelemetry/api';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it } from 'vitest';
import { withSpan } from './with-span.js';

const makeSut = () => createTestTelemetry();

describe('withSpan', () => {
  describe('dependency failures', () => {
    it('ends the span as an error with the exception and rethrows the original error', async () => {
      // Arrange
      const { telemetry, spans } = makeSut();
      const failure = new Error('banco fora');

      // Act
      const result = withSpan(telemetry.tracer, 'orders.invoice', async () => {
        throw failure;
      });

      // Assert
      await expect(result).rejects.toBe(failure);
      const [span] = spans.getFinishedSpans();
      expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'banco fora' });
      expect(span?.events).toEqual([expect.objectContaining({ name: 'exception' })]);
    });
  });

  describe('happy path', () => {
    it('returns the result inside a child span of the active one', async () => {
      // Arrange
      const { telemetry, spans } = makeSut();

      // Act
      const result = await withSpan(telemetry.tracer, 'parent', () =>
        withSpan(telemetry.tracer, 'child', async () => 42, { step: 'one' }),
      );

      // Assert
      expect(result).toBe(42);
      const [child, parent] = spans.getFinishedSpans();
      expect(child?.name).toBe('child');
      expect(child?.attributes).toEqual({ step: 'one' });
      expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
      expect(child?.spanContext().traceId).toBe(parent?.spanContext().traceId);
    });
  });
});
