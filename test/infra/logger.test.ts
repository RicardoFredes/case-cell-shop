import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

describe('structured logger', () => {
  it('logs the request with event, route, status, duration and correlation ids', async () => {
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database: healthyDatabase, erp: new FakeErpService() });
    app.get('/items/:id', (c) => c.json({ id: c.req.param('id') }));

    const res = await app.request('/items/7', { headers: { 'x-correlation-id': 'jornada-1' } });

    const log = lines.find((l) => l.event === 'http.request');
    expect(log).toMatchObject({
      level: 'info',
      service: 'test',
      method: 'GET',
      path: '/items/7',
      route: '/items/:id',
      status: 200,
      requestId: res.headers.get('x-request-id'),
      correlationId: 'jornada-1',
    });
    expect(log?.durationMs).toBeTypeOf('number');
    expect(log?.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('uses warn for 4xx, error for 5xx and debug for the health check', async () => {
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database: healthyDatabase, erp: new FakeErpService() });
    app.get('/boom', () => {
      throw new Error('falha');
    });

    await app.request('/nao-existe');
    await app.request('/boom');
    await app.request('/health');

    const levelOf = (path: string) => lines.find((l) => l.event === 'http.request' && l.path === path)?.level;
    expect(levelOf('/nao-existe')).toBe('warn');
    expect(levelOf('/boom')).toBe('error');
    expect(levelOf('/health')).toBe('debug');
  });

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
