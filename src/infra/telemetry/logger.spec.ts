import { describe, expect, it } from 'vitest';
import { createTestLogger } from '../../../test/helpers/logger.js';

describe('structured logger', () => {
  it('does not add request ids to logs outside a request', () => {
    const { logger, lines } = createTestLogger();

    logger.info({ event: 'server.started' }, 'servidor ouvindo');

    expect(lines[0]).not.toHaveProperty('requestId');
    expect(lines[0]).not.toHaveProperty('correlationId');
  });

  it('redacts sensitive headers', () => {
    const { logger, lines } = createTestLogger();

    logger.info({ headers: { authorization: 'Bearer segredo', accept: 'json' } }, 'teste');

    expect(lines[0]?.headers).toEqual({ authorization: '[Redacted]', accept: 'json' });
  });
});
