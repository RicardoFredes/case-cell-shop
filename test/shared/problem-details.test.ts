import { createRoute, z } from '@hono/zod-openapi';

import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { AppError, ConflictError, NotFoundError } from '../../src/shared/errors/index.js';
import {
  type ProblemDetails,
  ProblemDetailsSchema,
} from '../../src/shared/http/schemas/problem-details.schema.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

const TAG = 'tag:casecellshop.dev,2026:problem:';

const problemOf = async (res: Response): Promise<ProblemDetails> => (await res.json()) as ProblemDetails;

function appWithErrors() {
  const { logger, lines } = createTestLogger();
  const app = createApp({ logger, database: healthyDatabase });

  app.get('/conflict', () => {
    throw new ConflictError('Estoque insuficiente para o produto p1', {
      code: 'OUT_OF_STOCK',
      title: 'Out Of Stock',
    });
  });
  app.get('/order-not-found', () => {
    throw new NotFoundError('Pedido o-1 não encontrado', {
      code: 'ORDER_NOT_FOUND',
      title: 'Order Not Found',
    });
  });
  app.get('/boom', () => {
    throw new Error('segredo interno');
  });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/validated',
      request: {
        query: z.object({ page: z.coerce.number().int().positive().optional() }),
        body: {
          content: {
            'application/json': {
              schema: z.object({
                items: z
                  .array(z.object({ productId: z.string(), quantity: z.number().int().positive() }))
                  .min(1),
              }),
            },
          },
        },
      },
      responses: { 200: { description: 'ok' } },
    }),
    (c) => c.body(null, 200),
  );
  return { app, lines };
}

const postJson = (body: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body,
});

describe('Problem Details (RFC 9457)', () => {
  const { app, lines } = appWithErrors();

  it('422 com errors por campo (caminho com pontos) quando o body não passa no schema', async () => {
    const res = await app.request(
      '/validated',
      postJson(JSON.stringify({ items: [{ productId: 'p1', quantity: 0 }] })),
    );

    expect(res.status).toBe(422);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    const body = await problemOf(res);
    expect(body).toMatchObject({
      type: `${TAG}validation-error`,
      title: 'Validation Error',
      status: 422,
      code: 'VALIDATION_ERROR',
      instance: '/validated',
    });
    expect(body.errors).toEqual([{ field: 'items.0.quantity', message: expect.any(String) }]);
    expect(ProblemDetailsSchema.safeParse(body).success).toBe(true);
  });

  it('422 também para query inválida, com o nome do parâmetro em field', async () => {
    const res = await app.request(
      '/validated?page=0',
      postJson(JSON.stringify({ items: [{ productId: 'p1', quantity: 1 }] })),
    );

    expect(res.status).toBe(422);
    expect((await problemOf(res)).errors).toEqual([{ field: 'page', message: expect.any(String) }]);
  });

  it('400 about:blank quando o JSON é malformado (corpo ilegível)', async () => {
    const res = await app.request('/validated', postJson('{"items": ['));

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    const body = await problemOf(res);
    expect(body).toMatchObject({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'MALFORMED_JSON',
    });
    expect(body).not.toHaveProperty('errors');
  });

  it('404 about:blank para rota inexistente, com title da frase padrão do status', async () => {
    const res = await app.request('/nao-existe');

    expect(res.status).toBe(404);
    expect(await problemOf(res)).toMatchObject({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'ROUTE_NOT_FOUND',
    });
  });

  it('404 de domínio usa type e title próprios', async () => {
    const res = await app.request('/order-not-found');

    expect(res.status).toBe(404);
    expect(await problemOf(res)).toMatchObject({
      type: `${TAG}order-not-found`,
      title: 'Order Not Found',
      code: 'ORDER_NOT_FOUND',
      detail: 'Pedido o-1 não encontrado',
    });
  });

  it('409 de domínio (ConflictError) com type derivado do code', async () => {
    const res = await app.request('/conflict');

    expect(res.status).toBe(409);
    const body = await problemOf(res);
    expect(body).toEqual({
      type: `${TAG}out-of-stock`,
      title: 'Out Of Stock',
      status: 409,
      detail: 'Estoque insuficiente para o produto p1',
      instance: '/conflict',
      code: 'OUT_OF_STOCK',
      requestId: res.headers.get('x-request-id'),
      correlationId: res.headers.get('x-correlation-id'),
    });
    expect(ProblemDetailsSchema.safeParse(body).success).toBe(true);
  });

  it('AppError sem title explícito usa a frase padrão do status, mas mantém type de domínio', async () => {
    const local = appWithErrors().app;
    local.get('/teapot', () => {
      throw new AppError('Sem chá', { code: 'NO_TEA', status: 418 });
    });

    const res = await local.request('/teapot');

    expect(await problemOf(res)).toMatchObject({ type: `${TAG}no-tea`, title: "I'm a Teapot", status: 418 });
  });

  it('500 about:blank sem vazar detalhes e com o stack logado', async () => {
    const res = await app.request('/boom');

    expect(res.status).toBe(500);
    const body = await problemOf(res);
    expect(body).toMatchObject({
      type: 'about:blank',
      title: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
    });
    expect(JSON.stringify(body)).not.toContain('segredo');

    const log = lines.find((l) => l.event === 'http.unhandled_error');
    expect(log).toMatchObject({ level: 'error', requestId: res.headers.get('x-request-id') });
    expect((log?.err as { stack?: string } | undefined)?.stack).toContain('segredo interno');
  });

  it('correlationId do corpo é o recebido do cliente', async () => {
    const res = await app.request('/conflict', { headers: { 'x-correlation-id': 'jornada-7' } });

    expect((await problemOf(res)).correlationId).toBe('jornada-7');
  });

  it('sem x-correlation-id, o correlationId do corpo cai no requestId', async () => {
    const res = await app.request('/conflict');

    const body = await problemOf(res);
    expect(body.correlationId).toBe(body.requestId);
  });

  it('o OpenAPI documenta ProblemDetails com errors como array de { field, message }', async () => {
    const spec = (await (await app.request('/openapi.json')).json()) as {
      components: {
        schemas: { ProblemDetails: { properties: Record<string, { type?: string; items?: unknown }> } };
      };
    };

    const props = spec.components.schemas.ProblemDetails.properties;
    expect(props).toHaveProperty('correlationId');
    expect(props.errors?.type).toBe('array');
  });
});
