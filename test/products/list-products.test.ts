import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/infra/database/client.js';
import { CATALOG_SEED, type ErpService, FakeErpService } from '../../src/infra/erp/index.js';
import { seedStock } from '../../src/modules/inventory/index.js';
import { createTestApp } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

/** Produto da seed do ERP pela posição; falha cedo se a seed encolher. */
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

/** Dublê do contrato para falhas que o FakeErpService ainda não simula (passo 16). */
const makeErpDouble = (listProducts: ErpService['listProducts']): ErpService => ({
  listProducts,
  getProductsByIds: async () => [],
});

describe('GET /products', () => {
  let database: Database;

  // Estoque só para os dois primeiros produtos: o terceiro exercita "sem linha de estoque".
  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: FIRST.id, available: 12 },
      { productId: SECOND.id, available: 0 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = (overrides: { erp?: ErpService } = {}) =>
    createTestApp({ database, erpCatalogTimeoutMs: ERP_TIMEOUT_MS, ...overrides });

  describe('invalid input', () => {
    it.each([
      ['limit=101', 'limit'],
      ['page=0', 'page'],
    ])('returns 422 with per-field errors for %s, without calling the ERP', async (query, field) => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { app } = makeSut({ erp });

      // Act
      const res = await app.request(`/products?${query}`);

      // Assert
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [expect.objectContaining({ field })],
      });
      expect(listProducts).not.toHaveBeenCalled();
    });
  });

  describe('business rules', () => {
    it('shows a product without a stock row as out of stock', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const body = (await (await app.request('/products')).json()) as ProductsBody;

      // Assert
      expect(body.data.items[2]).toMatchObject({ id: THIRD.id, availableQuantity: 0, inStock: false });
    });
  });

  describe('dependency failures', () => {
    it('returns 503 CATALOG_UNAVAILABLE with Retry-After when the ERP fails', async () => {
      // Arrange
      const erp = makeErpDouble(() => Promise.reject(new Error('ERP fora do ar')));
      const { app, lines } = makeSut({ erp });

      // Act
      const res = await app.request('/products');

      // Assert
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toBe('application/problem+json');
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({
        status: 503,
        code: 'CATALOG_UNAVAILABLE',
        title: 'Catalog Unavailable',
        type: 'tag:casecellshop.dev,2026:problem:catalog-unavailable',
      });
      expect(lines).toContainEqual(expect.objectContaining({ event: 'products.catalog_unavailable' }));
    });

    it('returns 503 at the configured deadline when the ERP never answers', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { app } = makeSut({ erp: makeErpDouble(() => new Promise<never>(() => {})) });

      try {
        // Act
        const pending = app.request('/products');
        await vi.advanceTimersByTimeAsync(ERP_TIMEOUT_MS);
        const res = await pending;

        // Assert
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('edge cases', () => {
    it('uses the default pagination (page 1, limit 20) without query params', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const body = (await (await app.request('/products')).json()) as ProductsBody;

      // Assert
      expect(body.meta.pagination).toMatchObject({ page: 1, limit: 20 });
    });

    it('calls the ERP on every request (no cache yet; step 08 flips this)', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const { app } = makeSut({ erp });

      // Act
      await app.request('/products');
      await app.request('/products');

      // Assert
      expect(listProducts).toHaveBeenCalledTimes(2);
    });

    it('shows a compare-at price changed in the ERP on the very next request', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { app } = makeSut({ erp });
      erp.updateProduct(FIRST.id, { compareAtPriceCents: FIRST.priceCents + 2000 });

      // Act
      const body = (await (await app.request('/products')).json()) as ProductsBody;

      // Assert
      expect(body.data.items[0]).toMatchObject({
        id: FIRST.id,
        compareAtPriceCents: FIRST.priceCents + 2000,
      });
    });

    it('shows a price changed in the ERP on the very next request (no cache yet)', async () => {
      // Arrange
      const erp = new FakeErpService();
      const { app } = makeSut({ erp });
      await app.request('/products');
      erp.updateProduct(FIRST.id, { priceCents: 1990 });

      // Act
      const body = (await (await app.request('/products')).json()) as ProductsBody;

      // Assert
      expect(body.data.items[0]).toMatchObject({ id: FIRST.id, priceCents: 1990 });
    });
  });

  describe('happy path', () => {
    it('documents GET /products with 200, 422 and 503 in OpenAPI', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const spec = (await (await app.request('/openapi.json')).json()) as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
        components: { schemas: Record<string, unknown> };
      };

      // Assert
      expect(Object.keys(spec.paths['/products']?.get?.responses ?? {})).toEqual(
        expect.arrayContaining(['200', '422', '503']),
      );
      expect(spec.components.schemas).toHaveProperty('Product');
    });

    it('registers ProductImage in OpenAPI', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const spec = (await (await app.request('/openapi.json')).json()) as {
        components: { schemas: Record<string, unknown> };
      };

      // Assert
      expect(spec.components.schemas).toHaveProperty('ProductImage');
    });

    it('returns 200 with the paginated envelope, ERP data and store availability', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const res = await app.request('/products?page=1&limit=20');

      // Assert
      expect(res.status).toBe(200);
      const body = (await res.json()) as ProductsBody;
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
