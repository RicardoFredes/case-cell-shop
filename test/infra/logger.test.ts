import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

describe('logger estruturado', () => {
  it('loga a requisição com event, rota, status, duração e ids de correlação', async () => {
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database: healthyDatabase });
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

  it('usa warn para 4xx, error para 5xx e debug para o health check', async () => {
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database: healthyDatabase });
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

  it('não inclui ids de requisição em logs fora de uma requisição', () => {
    const { logger, lines } = createTestLogger();

    logger.info({ event: 'server.started' }, 'servidor ouvindo');

    expect(lines[0]).not.toHaveProperty('requestId');
    expect(lines[0]).not.toHaveProperty('correlationId');
  });

  it('não vaza headers sensíveis', () => {
    const { logger, lines } = createTestLogger();

    logger.info({ headers: { authorization: 'Bearer segredo', accept: 'json' } }, 'teste');

    expect(lines[0]?.headers).toEqual({ authorization: '[Redacted]', accept: 'json' });
  });
});
