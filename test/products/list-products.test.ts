import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { makeErpDouble, seedProduct } from '@test/helpers/erp.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cache } from '@/infra/cache/index.js';
import type { Database } from '@/infra/database/client.js';
import { CATALOG_SEED, type ErpService, FakeErpService } from '@/infra/erp/index.js';
import { productStock, seedStock } from '@/modules/inventory/index.js';

const STRATEGY = { freshMs: 1_000, staleWhileRevalidateMs: 9_000, staleIfErrorMs: 60_000 };

const FIRST = seedProduct(0);
const SECOND = seedProduct(1);
const THIRD = seedProduct(2);
const ERP_TIMEOUT_MS = 30;

type ProductsBody = {
  data: { items: Array<Record<string, unknown>> };
  meta: {
    requestId: string;
    pagination: Record<string, unknown>;
    cache: { stale: boolean; ageSeconds: number };
  };
};

describe('GET /products', () => {
  let database: Database;

  // Stock only for the first two products: the third exercises "no stock row". Date is faked so tests
  // age cache entries with vi.setSystemTime instead of waiting.
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: FIRST.id, available: 12 },
      { productId: SECOND.id, available: 0 },
    ]);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await database.close();
  });

  const advanceClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

  const makeSut = (overrides: { erp?: ErpService; catalogCache?: Cache } = {}) =>
    createTestApp({
      database,
      erpCatalogTimeoutMs: ERP_TIMEOUT_MS,
      catalogCacheStrategy: STRATEGY,
      ...overrides,
    });

  describe('invalid input', () => {
    it.each([
      ['limit=101', 'limit'],
      ['page=0', 'page'],
    ])('returns 422 with per-field errors for %s, without calling the ERP', async (query, field) => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { client } = makeSut({ erp });

      // Act
      const res = await client.get(`/products?${query}`);

      // Assert
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [expect.objectContaining({ field })],
      });
      expect(listProducts).not.toHaveBeenCalled();
    });
  });

  describe('business rules', () => {
    it('shows a product without a stock row as out of stock', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body } = await client.get<ProductsBody>('/products');

      // Assert
      expect(body.data.items[2]).toMatchObject({ id: THIRD.id, availableQuantity: 0, inStock: false });
    });
  });

  describe('dependency failures', () => {
    it('returns 503 CATALOG_UNAVAILABLE with Retry-After when the ERP fails', async () => {
      // Arrange
      const erp = makeErpDouble({ listProducts: () => Promise.reject(new Error('ERP fora do ar')) });
      const { client, lines } = makeSut({ erp });

      // Act
      const res = await client.get('/products');

      // Assert
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toBe('application/problem+json');
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.body).toMatchObject({
        status: 503,
        code: 'CATALOG_UNAVAILABLE',
        title: 'Catalog Unavailable',
        type: 'tag:casecellshop.dev,2026:problem:catalog-unavailable',
      });
      expect(lines).toContainEqual(expect.objectContaining({ event: 'products.catalog_unavailable' }));
    });

    it('does not cache an ERP failure: once the backoff passes, the next request succeeds', async () => {
      // Arrange
      const erp = new FakeErpService();
      vi.spyOn(erp, 'listProducts').mockRejectedValueOnce(new Error('ERP fora do ar'));
      const { client } = makeSut({ erp });

      // Act
      const failed = await client.get('/products');
      advanceClock(1_000);
      const recovered = await client.get('/products');

      // Assert
      expect(failed.status).toBe(503);
      expect(recovered.status).toBe(200);
    });

    it('serves the stale catalog with meta.cache.stale, Age and Cache-Status stale-if-error when the ERP is down', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { client } = makeSut({ erp });
      await client.get('/products');
      vi.spyOn(erp, 'listProducts').mockRejectedValue(new Error('ERP fora do ar'));
      advanceClock(20_000);

      // Act
      const res = await client.get<ProductsBody>('/products');

      // Assert
      expect(res.status).toBe(200);
      expect(res.headers.get('age')).toBe('20');
      expect(res.headers.get('cache-status')).toBe('case-cell-shop; hit; ttl=-19; detail=stale-if-error');
      expect(res.body.meta.cache).toEqual({ stale: true, ageSeconds: 20 });
      expect(res.body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: FIRST.priceCents });
    });

    it('returns 503 once the stale catalog is past stale-if-error', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { client } = makeSut({ erp });
      await client.get('/products');
      vi.spyOn(erp, 'listProducts').mockRejectedValue(new Error('ERP fora do ar'));
      advanceClock(STRATEGY.freshMs + STRATEGY.staleIfErrorMs);

      // Act
      const res = await client.get('/products');

      // Assert
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
    });

    it('returns 503 at the configured deadline when the ERP never answers', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client } = makeSut({
        erp: makeErpDouble({ listProducts: () => new Promise<never>(() => {}) }),
      });

      try {
        // Act
        const pending = client.get('/products');
        await vi.advanceTimersByTimeAsync(ERP_TIMEOUT_MS);
        const res = await pending;

        // Assert
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('edge cases', () => {
    it('uses the default pagination (page 1, limit 20) without query params', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body } = await client.get<ProductsBody>('/products');

      // Assert
      expect(body.meta.pagination).toMatchObject({ page: 1, limit: 20 });
    });

    it('makes one ERP call for 20 concurrent requests on an empty cache', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { client } = makeSut({ erp });

      // Act
      const responses = await Promise.all(Array.from({ length: 20 }, () => client.get('/products')));

      // Assert
      expect(listProducts).toHaveBeenCalledTimes(1);
      expect(responses.every((res) => res.status === 200)).toBe(true);
    });

    it('calls the ERP once for repeated requests while the catalog is fresh', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { client } = makeSut({ erp });

      // Act
      await client.get('/products');
      await client.get('/products');

      // Assert
      expect(listProducts).toHaveBeenCalledTimes(1);
    });

    it('caches each page and limit separately', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { client } = makeSut({ erp });

      // Act
      await client.get('/products?page=1&limit=2');
      await client.get('/products?page=2&limit=2');
      await client.get('/products?page=1&limit=3');
      await client.get('/products?page=1&limit=2');

      // Assert
      expect(listProducts).toHaveBeenCalledTimes(3);
    });

    it('shows a stock change right away, even with the catalog cached', async () => {
      // Arrange
      const { client } = makeSut();
      await client.get('/products');
      await database.db
        .update(productStock)
        .set({ available: 3 })
        .where(eq(productStock.productId, FIRST.id));

      // Act
      const { body } = await client.get<ProductsBody>('/products');

      // Assert
      expect(body.data.items[0]).toMatchObject({ id: FIRST.id, availableQuantity: 3 });
    });

    it('shows a compare-at price changed in the ERP on the very next request', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { client } = makeSut({ erp });
      erp.updateProduct(FIRST.id, { compareAtPriceCents: FIRST.priceCents + 2000 });

      // Act
      const { body } = await client.get<ProductsBody>('/products');

      // Assert
      expect(body.data.items[0]).toMatchObject({
        id: FIRST.id,
        compareAtPriceCents: FIRST.priceCents + 2000,
      });
    });

    it('shows a price changed in the ERP after one stale response refreshes the cache', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { client, lines } = makeSut({ erp });
      await client.get('/products');
      erp.updateProduct(FIRST.id, { priceCents: 1990 });
      advanceClock(2_000);

      // Act
      const stale = await client.get<ProductsBody>('/products');
      await vi.waitFor(() =>
        expect(lines).toContainEqual(expect.objectContaining({ event: 'products.cache_refreshed' })),
      );
      const refreshed = await client.get<ProductsBody>('/products');

      // Assert
      expect(stale.body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: FIRST.priceCents });
      expect(stale.body.meta.cache.stale).toBe(true);
      expect(stale.headers.get('cache-status')).toBe(
        'case-cell-shop; hit; ttl=-1; detail=stale-while-revalidate',
      );
      expect(refreshed.body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: 1990 });
      expect(refreshed.body.meta.cache.stale).toBe(false);
    });
  });

  describe('happy path', () => {
    it('documents GET /products with 200, 422 and 503 in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
        components: { schemas: Record<string, unknown> };
      }>('/openapi.json');

      // Assert
      expect(Object.keys(spec.paths['/products']?.get?.responses ?? {})).toEqual(
        expect.arrayContaining(['200', '422', '503']),
      );
      expect(spec.components.schemas).toHaveProperty('Product');
    });

    it('documents the cache headers and meta.cache in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        paths: Record<string, Record<string, { responses: Record<string, { headers?: object }> }>>;
        components: { schemas: Record<string, unknown> };
      }>('/openapi.json');

      // Assert
      expect(Object.keys(spec.paths['/products']?.get?.responses['200']?.headers ?? {})).toEqual(
        expect.arrayContaining(['Age', 'Cache-Status', 'Server-Timing', 'Cache-Control']),
      );
      expect(spec.components.schemas).toHaveProperty('CatalogCacheMeta');
    });

    it('answers Age 0, Cache-Status miss, Server-Timing and no-cache when the catalog comes straight from the ERP', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get<ProductsBody>('/products');

      // Assert
      expect(res.headers.get('age')).toBe('0');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(res.headers.get('cache-status')).toBe('case-cell-shop; fwd=miss; ttl=1');
      expect(res.headers.get('server-timing')).toMatch(
        /^cache;desc="miss", erp;dur=[\d.]+, total;dur=[\d.]+$/,
      );
      expect(res.body.meta.cache).toEqual({ stale: false, ageSeconds: 0 });
    });

    it('registers ProductImage in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        components: { schemas: Record<string, unknown> };
      }>('/openapi.json');

      // Assert
      expect(spec.components.schemas).toHaveProperty('ProductImage');
    });

    it('returns 200 with the paginated envelope, ERP data and store availability', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get<ProductsBody>('/products?page=1&limit=20');

      // Assert
      expect(res.status).toBe(200);
      const { body } = res;
      expect(body.data.items).toHaveLength(20);
      expect(body.data.items[0]).toEqual({
        id: FIRST.id,
        sku: FIRST.sku,
        name: FIRST.name,
        description: FIRST.description,
        brand: FIRST.brand,
        category: FIRST.category,
        attributes: FIRST.attributes,
        images: FIRST.images,
        priceCents: FIRST.priceCents,
        compareAtPriceCents: FIRST.compareAtPriceCents,
        currency: 'BRL',
        availableQuantity: 12,
        inStock: true,
      });
      expect(body.data.items[1]).toMatchObject({ id: SECOND.id, availableQuantity: 0, inStock: false });
      expect(body.meta.pagination).toEqual({
        page: 1,
        limit: 20,
        totalItems: CATALOG_SEED.length,
        totalPages: Math.ceil(CATALOG_SEED.length / 20),
        hasNextPage: true,
        hasPreviousPage: false,
      });
    });
  });
});
