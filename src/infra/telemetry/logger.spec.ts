import { describe, expect, it } from 'vitest';
import { createTestLogger } from '../../../test/helpers/logger.js';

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
});
