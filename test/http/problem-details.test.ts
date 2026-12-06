import { createRoute, z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { AppError, ConflictError, NotFoundError } from '../../src/shared/errors/index.js';
import {
  type ProblemDetails,
  ProblemDetailsSchema,
} from '../../src/shared/http/schemas/problem-details.schema.js';
import { createTestApp } from '../helpers/app.js';

const TAG = 'tag:casecellshop.dev,2026:problem:';

const problemOf = async (res: Response): Promise<ProblemDetails> => (await res.json()) as ProblemDetails;

/** App com uma rota para cada tipo de erro do contrato. */
function makeSut() {
  const { app, lines } = createTestApp();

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
  app.get('/retry-later', () => {
    throw new AppError('Tente de novo em instantes', { code: 'BUSY', status: 503, retryAfterSeconds: 5 });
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
  it('422 with per-field errors (dotted path) when the body fails the schema', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request(
      '/validated',
      postJson(JSON.stringify({ items: [{ productId: 'p1', quantity: 0 }] })),
    );

    // Assert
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

  it('422 for an invalid query too, with the parameter name as field', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request(
      '/validated?page=0',
      postJson(JSON.stringify({ items: [{ productId: 'p1', quantity: 1 }] })),
    );

    // Assert
    expect(res.status).toBe(422);
    expect((await problemOf(res)).errors).toEqual([{ field: 'page', message: expect.any(String) }]);
  });

  it('400 about:blank when the JSON is malformed (unreadable body)', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/validated', postJson('{"items": ['));

    // Assert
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

  it('404 about:blank for an unknown route, titled with the standard status phrase', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/nao-existe');

    // Assert
    expect(res.status).toBe(404);
    expect(await problemOf(res)).toMatchObject({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'ROUTE_NOT_FOUND',
    });
  });

  it('domain 404 uses its own type and title', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/order-not-found');

    // Assert
    expect(res.status).toBe(404);
    expect(await problemOf(res)).toMatchObject({
      type: `${TAG}order-not-found`,
      title: 'Order Not Found',
      code: 'ORDER_NOT_FOUND',
      detail: 'Pedido o-1 não encontrado',
    });
  });

  it('domain 409 (ConflictError) with a type derived from the code', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/conflict');

    // Assert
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

  it('AppError without an explicit title uses the status phrase but keeps a domain type', async () => {
    // Arrange
    const { app } = makeSut();
    app.get('/teapot', () => {
      throw new AppError('Sem chá', { code: 'NO_TEA', status: 418 });
    });

    // Act
    const res = await app.request('/teapot');

    // Assert
    expect(await problemOf(res)).toMatchObject({ type: `${TAG}no-tea`, title: "I'm a Teapot", status: 418 });
  });

  it('sends Retry-After when the AppError carries retryAfterSeconds, and omits it otherwise', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const withHeader = await app.request('/retry-later');
    const withoutHeader = await app.request('/conflict');

    // Assert
    expect(withHeader.status).toBe(503);
    expect(withHeader.headers.get('retry-after')).toBe('5');
    expect(await problemOf(withHeader)).toMatchObject({ code: 'BUSY', status: 503 });
    expect(withoutHeader.headers.get('retry-after')).toBeNull();
  });

  it('500 about:blank without leaking details, with the stack logged', async () => {
    // Arrange
    const { app, lines } = makeSut();

    // Act
    const res = await app.request('/boom');

    // Assert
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

  it('body correlationId is the one received from the client', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/conflict', { headers: { 'x-correlation-id': 'jornada-7' } });

    // Assert
    expect((await problemOf(res)).correlationId).toBe('jornada-7');
  });

  it('body correlationId falls back to requestId without x-correlation-id', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/conflict');

    // Assert
    const body = await problemOf(res);
    expect(body.correlationId).toBe(body.requestId);
  });

  it('OpenAPI documents ProblemDetails with errors as an array of { field, message }', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const spec = (await (await app.request('/openapi.json')).json()) as {
      components: {
        schemas: { ProblemDetails: { properties: Record<string, { type?: string; items?: unknown }> } };
      };
    };

    // Assert
    const props = spec.components.schemas.ProblemDetails.properties;
    expect(props).toHaveProperty('correlationId');
    expect(props.errors?.type).toBe('array');
  });
});
