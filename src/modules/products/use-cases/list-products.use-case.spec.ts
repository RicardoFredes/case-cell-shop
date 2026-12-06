import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeErpProduct } from '../../../../test/helpers/erp-product.js';
import { createTestLogger } from '../../../../test/helpers/logger.js';
import type { ErpService } from '../../../infra/erp/index.js';
import { TimeoutError } from '../../../shared/async/with-timeout.js';
import type { StockReader } from '../../inventory/index.js';
import { CatalogUnavailableError } from '../errors.js';
import { type ListProductsInput, ListProductsUseCase } from './list-products.use-case.js';

const ERP_TIMEOUT_MS = 100;

const makeListProductsInput = (overrides: Partial<ListProductsInput> = {}): ListProductsInput => ({
  page: 1,
  limit: 20,
  ...overrides,
});

/** Manual clock: the use case measures durations through `now()`, so tests never depend on real time. */
const makeClock = () => {
  let current = 0;
  return {
    now: () => current,
    tick: (ms: number) => {
      current += ms;
    },
  };
};

type SutTypes = {
  sut: ListProductsUseCase;
  listProducts: ReturnType<typeof vi.fn<ErpService['listProducts']>>;
  findAvailability: ReturnType<typeof vi.fn<StockReader['findAvailability']>>;
  clock: ReturnType<typeof makeClock>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

const makeSut = (): SutTypes => {
  const listProducts = vi.fn<ErpService['listProducts']>().mockResolvedValue({
    items: [makeErpProduct({ id: 'a' }), makeErpProduct({ id: 'b', priceCents: 8990 })],
    totalItems: 2,
  });
  const findAvailability = vi.fn<StockReader['findAvailability']>().mockResolvedValue(
    new Map([
      ['a', 12],
      ['b', 0],
    ]),
  );
  const clock = makeClock();
  const { logger, lines } = createTestLogger();
  const sut = new ListProductsUseCase({
    erp: { listProducts },
    stock: { findAvailability },
    logger,
    erpTimeoutMs: ERP_TIMEOUT_MS,
    now: clock.now,
  });
  return { sut, listProducts, findAvailability, clock, lines };
};

describe('ListProductsUseCase', () => {
  describe('business rules', () => {
    it('treats a product without a stock row as out of stock and logs products.stock_missing', async () => {
      // Arrange
      const { sut, findAvailability, lines } = makeSut();
      findAvailability.mockResolvedValue(new Map([['a', 12]]));

      // Act
      const result = await sut.execute(makeListProductsInput());

      // Assert
      expect(result.items[1]).toMatchObject({ id: 'b', availableQuantity: 0, inStock: false });
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'products.stock_missing', productIds: ['b'] }),
      );
    });
  });

  describe('compare-at price', () => {
    it.each([
      ['lower than', 3990],
      ['equal to', 4990],
    ])(
      'drops a compare-at price %s the sale price and logs products.invalid_compare_at_price',
      async (_case, compareAtPriceCents) => {
        // Arrange
        const { sut, listProducts, lines } = makeSut();
        listProducts.mockResolvedValue({ items: [makeErpProduct({ compareAtPriceCents })], totalItems: 1 });

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(result.items[0]).toMatchObject({ priceCents: 4990, compareAtPriceCents: null });
        expect(lines).toContainEqual(
          expect.objectContaining({
            level: 'warn',
            event: 'products.invalid_compare_at_price',
            productId: 'a',
          }),
        );
      },
    );

    it('keeps a compare-at price above the sale price', async () => {
      // Arrange
      const { sut, listProducts, lines } = makeSut();
      listProducts.mockResolvedValue({
        items: [makeErpProduct({ compareAtPriceCents: 6990 })],
        totalItems: 1,
      });

      // Act
      const result = await sut.execute(makeListProductsInput());

      // Assert
      expect(result.items[0]).toMatchObject({ priceCents: 4990, compareAtPriceCents: 6990 });
      expect(lines).not.toContainEqual(
        expect.objectContaining({ event: 'products.invalid_compare_at_price' }),
      );
    });
  });

  describe('dependency failures', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('fails with CatalogUnavailableError when the ERP times out, aborting the call and skipping stock', async () => {
      // Arrange
      const { sut, listProducts, findAvailability, lines } = makeSut();
      let received: AbortSignal | undefined;
      listProducts.mockImplementation((_page, options) => {
        received = options?.signal;
        return new Promise<never>(() => {});
      });

      // Act
      const promise = sut.execute(makeListProductsInput());
      const assertion = expect(promise).rejects.toSatisfy(
        (err) => err instanceof CatalogUnavailableError && err.cause instanceof TimeoutError,
      );
      await vi.advanceTimersByTimeAsync(ERP_TIMEOUT_MS);

      // Assert
      await assertion;
      expect(received?.aborted).toBe(true);
      expect(findAvailability).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'products.catalog_unavailable', reason: 'timeout' }),
      );
    });

    it('fails with CatalogUnavailableError when the ERP errors, without reading stock', async () => {
      // Arrange
      const { sut, listProducts, findAvailability, lines } = makeSut();
      const failure = new Error('ERP fora do ar');
      listProducts.mockRejectedValue(failure);

      // Act
      const promise = sut.execute(makeListProductsInput());

      // Assert
      await expect(promise).rejects.toSatisfy(
        (err) => err instanceof CatalogUnavailableError && err.cause === failure,
      );
      expect(findAvailability).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'products.catalog_unavailable', reason: 'error' }),
      );
    });

    it('lets a stock (database) failure propagate untouched, without logging products.listed', async () => {
      // Arrange
      const { sut, findAvailability, lines } = makeSut();
      const dbFailure = new Error('banco fora do ar');
      findAvailability.mockRejectedValue(dbFailure);

      // Act
      const promise = sut.execute(makeListProductsInput());

      // Assert
      await expect(promise).rejects.toBe(dbFailure);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'products.listed' }));
    });
  });

  describe('edge cases', () => {
    it('does not query stock when the page is empty', async () => {
      // Arrange
      const { sut, listProducts, findAvailability } = makeSut();
      listProducts.mockResolvedValue({ items: [], totalItems: 2 });

      // Act
      const result = await sut.execute(makeListProductsInput({ page: 5 }));

      // Assert
      expect(result).toEqual({ items: [], totalItems: 2 });
      expect(findAvailability).not.toHaveBeenCalled();
    });

    it('reads stock once, only for the ids on the page (no N+1)', async () => {
      // Arrange
      const { sut, findAvailability } = makeSut();

      // Act
      await sut.execute(makeListProductsInput());

      // Assert
      expect(findAvailability).toHaveBeenCalledTimes(1);
      expect(findAvailability).toHaveBeenCalledWith(['a', 'b']);
    });

    it('returns an empty image list for a product without images', async () => {
      // Arrange
      const { sut, listProducts } = makeSut();
      listProducts.mockResolvedValue({ items: [makeErpProduct({ images: [] })], totalItems: 1 });

      // Act
      const result = await sut.execute(makeListProductsInput());

      // Assert
      expect(result.items[0]?.images).toEqual([]);
    });
  });

  describe('happy path', () => {
    it('passes page and limit to the ERP with a signal and returns its totalItems', async () => {
      // Arrange
      const { sut, listProducts } = makeSut();

      // Act
      const result = await sut.execute(makeListProductsInput({ page: 2, limit: 2 }));

      // Assert
      expect(listProducts).toHaveBeenCalledWith(
        { page: 2, limit: 2 },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(result.totalItems).toBe(2);
    });

    it('logs products.listed at debug with total and ERP durations', async () => {
      // Arrange
      const { sut, listProducts, findAvailability, clock, lines } = makeSut();
      listProducts.mockImplementation(async () => {
        clock.tick(40);
        return { items: [makeErpProduct()], totalItems: 1 };
      });
      findAvailability.mockImplementation(async () => {
        clock.tick(10);
        return new Map([['a', 1]]);
      });

      // Act
      await sut.execute(makeListProductsInput());

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'debug',
          event: 'products.listed',
          page: 1,
          limit: 20,
          itemCount: 1,
          erpDurationMs: 40,
          durationMs: 50,
        }),
      );
    });

    it('passes sku, description, brand, images (in order) and compare-at price through', async () => {
      // Arrange
      const { sut, listProducts } = makeSut();
      const product = makeErpProduct({ compareAtPriceCents: 6990 });
      listProducts.mockResolvedValue({ items: [product], totalItems: 1 });

      // Act
      const result = await sut.execute(makeListProductsInput());

      // Assert
      expect(result.items[0]).toMatchObject({
        sku: product.sku,
        description: product.description,
        brand: product.brand,
        images: product.images,
        compareAtPriceCents: 6990,
      });
    });

    it('merges ERP data with store availability, in cents and BRL', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const result = await sut.execute(makeListProductsInput());

      // Assert
      expect(result).toEqual({
        totalItems: 2,
        items: [
          {
            id: 'a',
            sku: 'CCS-IP15-SIL',
            name: 'Capinha de Silicone iPhone 15',
            description: 'Capinha de silicone macio para iPhone 15.',
            brand: 'CaseCell',
            category: 'phone-case',
            attributes: { deviceModel: 'iPhone 15', material: 'Silicone' },
            images: [
              { url: 'https://images.casecellshop.example/products/a/1.webp', alt: 'Frente da capinha' },
              { url: 'https://images.casecellshop.example/products/a/2.webp', alt: 'Verso da capinha' },
            ],
            priceCents: 4990,
            compareAtPriceCents: null,
            currency: 'BRL',
            availableQuantity: 12,
            inStock: true,
          },
          expect.objectContaining({ id: 'b', priceCents: 8990, availableQuantity: 0, inStock: false }),
        ],
      });
    });
  });
});
