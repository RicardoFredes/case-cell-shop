import { z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { HttpResponse } from '../../src/shared/http/helpers/response.helper.js';
import {
  createPaginatedResponseSchema,
  createSingleResponseSchema,
} from '../../src/shared/http/schemas/envelope.schema.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

const Item = z.object({ id: z.string(), name: z.string() });
const items = Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, name: `Capinha ${i}` }));

function appWithResponses() {
  const app = createApp({
    logger: createTestLogger().logger,
    database: healthyDatabase,
    erp: new FakeErpService(),
  });
  app.get('/ok', (c) => HttpResponse.ok(c, { id: 'p1', name: 'Capinha' }));
  app.post('/created', (c) => HttpResponse.created(c, { id: 'p1', name: 'Capinha' }));
  app.post('/accepted', (c) =>
    HttpResponse.accepted(c, { orderId: 'o-1', status: 'PENDING' }, '/orders/o-1/status'),
  );
  app.delete('/no-content', (c) => HttpResponse.noContent(c));
  app.get('/paginated', (c) => HttpResponse.paginated(c, { items, page: 1, limit: 2, totalItems: 3 }));
  return app;
}

describe('HttpResponse (envelopes)', () => {
  const app = appWithResponses();

  it('200: { data, meta.requestId } with data as an object', async () => {
    const res = await app.request('/ok');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      data: { id: 'p1', name: 'Capinha' },
      meta: { requestId: res.headers.get('x-request-id') },
    });
    expect(createSingleResponseSchema(Item).safeParse(body).success).toBe(true);
  });

  it('201: same envelope as a single resource', async () => {
    const res = await app.request('/created', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ data: { id: 'p1' }, meta: { requestId: expect.any(String) } });
  });

  it('202: envelope plus a Location header pointing to where to follow up', async () => {
    const res = await app.request('/accepted', { method: 'POST' });

    expect(res.status).toBe(202);
    expect(res.headers.get('location')).toBe('/orders/o-1/status');
    expect(await res.json()).toEqual({
      data: { orderId: 'o-1', status: 'PENDING' },
      meta: { requestId: res.headers.get('x-request-id') },
    });
  });

  it('204: empty body without a JSON content-type', async () => {
    const res = await app.request('/no-content', { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(res.headers.get('content-type')).toBeNull();
  });

  it('list: items in data.items (data is an object) and pagination in meta', async () => {
    const res = await app.request('/paginated');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      data: { items },
      meta: {
        requestId: res.headers.get('x-request-id'),
        pagination: {
          page: 1,
          limit: 2,
          totalItems: 3,
          totalPages: 2,
          hasNextPage: true,
          hasPreviousPage: false,
        },
      },
    });
    expect(createPaginatedResponseSchema(Item).safeParse(body).success).toBe(true);
  });

  it('GET /health stays without an envelope', async () => {
    const res = await app.request('/health');

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('meta');
    expect(body.status).toBe('ok');
  });
});
