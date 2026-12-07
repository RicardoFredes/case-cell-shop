import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it } from 'vitest';
import { withSpan } from '@/shared/observability/with-span.js';

const makeSut = () => createTestLogger();

describe('structured logger', () => {
  it('redacts sensitive headers', () => {
    // Arrange
    const { logger, lines } = makeSut();

    // Act
    logger.info({ headers: { authorization: 'Bearer segredo', accept: 'json' } }, 'teste');

    // Assert
    expect(lines[0]?.headers).toEqual({ authorization: '[Redacted]', accept: 'json' });
  });

  it('does not add request ids to logs outside a request', () => {
    // Arrange
    const { logger, lines } = makeSut();

    // Act
    logger.info({ event: 'server.started' }, 'servidor ouvindo');

    // Assert
    expect(lines[0]).not.toHaveProperty('requestId');
    expect(lines[0]).not.toHaveProperty('correlationId');
  });

  it('adds the traceId and spanId of the active span', async () => {
    // Arrange
    const { logger, lines } = makeSut();
    const { telemetry } = createTestTelemetry();

    // Act
    const spanContext = await withSpan(telemetry.tracer, 'checkout.place_order', async (span) => {
      logger.info({ event: 'checkout.placed' }, 'pedido criado');
      return span.spanContext();
    });

    // Assert
    expect(lines[0]).toMatchObject({ traceId: spanContext.traceId, spanId: spanContext.spanId });
  });

  it('does not add trace ids to logs outside a span', () => {
    // Arrange
    const { logger, lines } = makeSut();

    // Act
    logger.info({ event: 'server.started' }, 'servidor ouvindo');

    // Assert
    expect(lines[0]).not.toHaveProperty('traceId');
  });
});
