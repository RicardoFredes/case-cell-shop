import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Cache, MemoryCache } from '../../src/infra/cache/index.js';
import type { Database } from '../../src/infra/database/client.js';
import { CATALOG_SEED, type ErpService, FakeErpService } from '../../src/infra/erp/index.js';
import { productStock, seedStock } from '../../src/modules/inventory/index.js';
import { createTestApp } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

const CACHE_TTL_MS = 1_000;

/** Manual clock for the cache: TTL tests never wait for real time. */
const makeClock = () => {
  let current = 0;
  return {
    now: () => current,
    tick: (ms: number) => {
      current += ms;
    },
  };
};

/** ERP seed product by position; fails early if the seed shrinks. */
const seedProduct = (index: number) => {
  const product = CATALOG_SEED[index];
  if (!product) throw new Error(`CATALOG_SEED não tem o produto ${index}`);
  return product;
};

const FIRST = seedProduct(0);
const SECOND = seedProduct(1);
const THIRD = seedProduct(2);
const ERP_TIMEOUT_MS = 30;

type ProductsBody = {
  data: { items: Array<Record<string, unknown>> };
  meta: { requestId: string; pagination: Record<string, unknown> };
};

/** Contract double for failures the FakeErpService does not simulate. */
const makeErpDouble = (listProducts: ErpService['listProducts']): ErpService => ({
  listProducts,
  getProductsByIds: async () => [],
});

describe('GET /products', () => {
  let database: Database;

  // Stock only for the first two products: the third exercises "no stock row".
  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: FIRST.id, available: 12 },
      { productId: SECOND.id, available: 0 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = (overrides: { erp?: ErpService; catalogCache?: Cache } = {}) =>
    createTestApp({
      database,
      erpCatalogTimeoutMs: ERP_TIMEOUT_MS,
      catalogCacheTtlMs: CACHE_TTL_MS,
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
      const erp = makeErpDouble(() => Promise.reject(new Error('ERP fora do ar')));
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

    it('does not cache an ERP failure: the next request succeeds once the ERP is back', async () => {
      // Arrange
      const erp = new FakeErpService();
      vi.spyOn(erp, 'listProducts').mockRejectedValueOnce(new Error('ERP fora do ar'));
      const { client } = makeSut({ erp });

      // Act
      const failed = await client.get('/products');
      const recovered = await client.get('/products');

      // Assert
      expect(failed.status).toBe(503);
      expect(recovered.status).toBe(200);
    });

    it('returns 503 at the configured deadline when the ERP never answers', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client } = makeSut({ erp: makeErpDouble(() => new Promise<never>(() => {})) });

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

    it('calls the ERP once for repeated requests within the TTL', async () => {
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

    it('shows a price changed in the ERP only after the TTL', async () => {
      // Arrange
      const clock = makeClock();
      const erp = new FakeErpService();
      const { client } = makeSut({ erp, catalogCache: new MemoryCache({ maxEntries: 100, now: clock.now }) });
      await client.get('/products');
      erp.updateProduct(FIRST.id, { priceCents: 1990 });

      // Act
      const withinTtl = await client.get<ProductsBody>('/products');
      clock.tick(CACHE_TTL_MS + 1);
      const afterTtl = await client.get<ProductsBody>('/products');

      // Assert
      expect(withinTtl.body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: FIRST.priceCents });
      expect(afterTtl.body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: 1990 });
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
