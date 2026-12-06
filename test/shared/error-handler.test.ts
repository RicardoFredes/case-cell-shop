import { createRoute, z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { AppError, NotFoundError } from '../../src/shared/errors/index.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

function appWithFailingRoutes() {
  const { logger, lines } = createTestLogger();
  const app = createApp({ logger, database: healthyDatabase });
  app.get('/not-found', () => {
    throw new NotFoundError('Pedido não encontrado', 'ORDER_NOT_FOUND');
  });
  app.get('/conflict', () => {
    throw new AppError('Estoque insuficiente', { code: 'OUT_OF_STOCK', status: 409 });
  });
  app.get('/boom', () => {
    throw new Error('segredo interno');
  });
  app.openapi(
    createRoute({
      method: 'get',
      path: '/validated',
      request: { query: z.object({ qty: z.coerce.number().int().positive() }) },
      responses: { 200: { description: 'ok' } },
    }),
    (c) => c.body(null, 200),
  );
  return { app, lines };
}

describe('error handler (Problem Details)', () => {
  const { app, lines } = appWithFailingRoutes();

  it('converte AppError em Problem Details com status e código', async () => {
    const res = await app.request('/conflict');

    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toEqual({
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      detail: 'Estoque insuficiente',
      instance: '/conflict',
      code: 'OUT_OF_STOCK',
      requestId: res.headers.get('x-request-id'),
    });
  });

  it('usa o código específico do NotFoundError', async () => {
    const res = await app.request('/not-found');

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'ORDER_NOT_FOUND', detail: 'Pedido não encontrado' });
  });

  it('responde 404 em Problem Details para rota inexistente', async () => {
    const res = await app.request('/nao-existe');

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND', instance: '/nao-existe' });
  });

  it('responde 400 com detalhes quando a validação do zod falha', async () => {
    const res = await app.request('/validated?qty=-1');

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; errors: unknown };
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.errors).toBeDefined();
  });

  it('esconde a mensagem de erros inesperados e loga o erro com o requestId', async () => {
    const res = await app.request('/boom');

    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.detail).not.toContain('segredo');

    const log = lines.find((l) => l.event === 'http.unhandled_error');
    expect(log).toMatchObject({ level: 'error', requestId: res.headers.get('x-request-id') });
    expect(log?.err).toMatchObject({ message: 'segredo interno' });
  });
});
