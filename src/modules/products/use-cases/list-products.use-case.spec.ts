import { makeErpProduct } from '@test/helpers/erp-product.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cache } from '@/infra/cache/index.js';
import type { ErpService } from '@/infra/erp/index.js';
import type { StockReader } from '@/modules/inventory/index.js';
import { CatalogUnavailableError } from '@/modules/products/errors.js';
import { TimeoutError } from '@/shared/async/with-timeout.js';
import { type ListProductsInput, ListProductsUseCase } from './list-products.use-case.js';

const ERP_TIMEOUT_MS = 100;
const CACHE_KEY = 'products:catalog:page=1:limit=20';
const STRATEGY = { freshMs: 1_000, staleWhileRevalidateMs: 9_000, staleIfErrorMs: 60_000 };
const BACKOFF = { baseMs: 1_000, maxMs: 60_000 };
const ENTRY_TTL_MS = STRATEGY.freshMs + STRATEGY.staleIfErrorMs;
/** Wall-clock start: entries are aged against it. */
const T0 = 1_000_000;
const ERP_PAGE = {
  items: [makeErpProduct({ id: 'a' }), makeErpProduct({ id: 'b', priceCents: 8990 })],
  totalItems: 2,
};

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
  wallClock: ReturnType<typeof makeClock>;
  lines: ReturnType<typeof createTestLogger>['lines'];
  cacheGet: ReturnType<typeof vi.fn<Cache['get']>>;
  cacheSet: ReturnType<typeof vi.fn<Cache['set']>>;
  metric: ReturnType<typeof createTestTelemetry>['metric'];
};

const makeSut = (): SutTypes => {
  const listProducts = vi.fn<ErpService['listProducts']>().mockResolvedValue(ERP_PAGE);
  const findAvailability = vi.fn<StockReader['findAvailability']>().mockResolvedValue(
    new Map([
      ['a', 12],
      ['b', 0],
    ]),
  );
  const cacheGet = vi.fn<Cache['get']>().mockResolvedValue(undefined);
  const cacheSet = vi.fn<Cache['set']>().mockResolvedValue(undefined);
  const clock = makeClock();
  const wallClock = makeClock();
  wallClock.tick(T0);
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const sut = new ListProductsUseCase({
    erp: { listProducts },
    stock: { findAvailability },
    logger,
    erpTimeoutMs: ERP_TIMEOUT_MS,
    // vi.fn cannot keep the generic `get<T>` signature, so the double is cast back to the contract.
    cache: { get: cacheGet as Cache['get'], set: cacheSet },
    cacheStrategy: STRATEGY,
    refreshBackoff: BACKOFF,
    now: clock.now,
    currentTimeMs: wallClock.now,
    // Jitter fixed at half the ceiling: backoff delays are predictable.
    random: () => 0.5,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, listProducts, findAvailability, clock, wallClock, lines, cacheGet, cacheSet, metric };
};

/** Cached catalog entry written `ageMs` before T0. */
const makeEntry = (ageMs: number, page = { items: [makeErpProduct({ id: 'a' })], totalItems: 1 }) => ({
  page,
  cachedAt: T0 - ageMs,
});

/** Lets background work (the refresh promise and its cache write) settle. */
const flushBackground = async () => {
  await new Promise((resolve) => setImmediate(resolve));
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

  describe('catalog cache', () => {
    describe('dependency failures', () => {
      it('goes to the ERP and logs products.cache_unavailable when the cache read fails', async () => {
        // Arrange
        const { sut, listProducts, cacheGet, lines } = makeSut();
        cacheGet.mockRejectedValue(new Error('cache fora do ar'));

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(result.items).toHaveLength(2);
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(lines).toContainEqual(
          expect.objectContaining({ level: 'warn', event: 'products.cache_unavailable', operation: 'get' }),
        );
      });

      it('still answers and logs products.cache_unavailable when the cache write fails', async () => {
        // Arrange
        const { sut, cacheSet, lines } = makeSut();
        cacheSet.mockRejectedValue(new Error('cache fora do ar'));

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(result.items).toHaveLength(2);
        expect(lines).toContainEqual(
          expect.objectContaining({ level: 'warn', event: 'products.cache_unavailable', operation: 'set' }),
        );
      });

      it('does not cache an ERP failure on a miss', async () => {
        // Arrange
        const { sut, listProducts, cacheSet } = makeSut();
        listProducts.mockRejectedValue(new Error('ERP fora do ar'));

        // Act
        const promise = sut.execute(makeListProductsInput());

        // Assert
        await expect(promise).rejects.toBeInstanceOf(CatalogUnavailableError);
        expect(cacheSet).not.toHaveBeenCalled();
      });

      it('serves a stale entry and logs products.cache_refresh_failed when the background refresh fails', async () => {
        // Arrange
        const { sut, listProducts, cacheGet, lines } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(2_000));
        listProducts.mockRejectedValue(new Error('ERP fora do ar'));

        // Act
        const result = await sut.execute(makeListProductsInput());
        await flushBackground();

        // Assert
        expect(result.cache).toEqual({
          outcome: 'stale',
          stale: true,
          ageMs: 2_000,
          freshnessRemainingMs: -1_000,
        });
        expect(lines).toContainEqual(
          expect.objectContaining({ level: 'warn', event: 'products.cache_refresh_failed', attempt: 1 }),
        );
      });

      it('falls back to an entry past stale-while-revalidate when the ERP fails', async () => {
        // Arrange
        const { sut, listProducts, cacheGet, lines } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(20_000));
        listProducts.mockRejectedValue(new Error('ERP fora do ar'));

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(result.items.map((item) => item.id)).toEqual(['a']);
        expect(result.cache).toEqual({
          outcome: 'fallback',
          stale: true,
          ageMs: 20_000,
          freshnessRemainingMs: -19_000,
        });
        expect(lines).toContainEqual(
          expect.objectContaining({ event: 'products.catalog_unavailable', fallback: true }),
        );
      });

      it('fails with CatalogUnavailableError when the only entry is past stale-if-error', async () => {
        // Arrange
        const { sut, listProducts, cacheGet } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(STRATEGY.freshMs + STRATEGY.staleIfErrorMs));
        listProducts.mockRejectedValue(new Error('ERP fora do ar'));

        // Act
        const promise = sut.execute(makeListProductsInput());

        // Assert
        await expect(promise).rejects.toBeInstanceOf(CatalogUnavailableError);
      });

      it('does not call the ERP again while backing off, and calls it once the backoff ends', async () => {
        // Arrange
        const { sut, listProducts, wallClock } = makeSut();
        listProducts.mockRejectedValueOnce(new Error('ERP fora do ar'));
        await expect(sut.execute(makeListProductsInput())).rejects.toBeInstanceOf(CatalogUnavailableError);

        // Act
        const duringBackoff = sut.execute(makeListProductsInput());
        await expect(duringBackoff).rejects.toBeInstanceOf(CatalogUnavailableError);
        wallClock.tick(500);
        const afterBackoff = await sut.execute(makeListProductsInput());

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(2);
        expect(afterBackoff.items).toHaveLength(2);
      });

      it('grows the backoff with consecutive failures and resets it after a success', async () => {
        // Arrange
        const { sut, listProducts, wallClock } = makeSut();
        listProducts.mockRejectedValueOnce(new Error('falha 1')).mockRejectedValueOnce(new Error('falha 2'));
        await expect(sut.execute(makeListProductsInput())).rejects.toThrow();
        wallClock.tick(500);
        await expect(sut.execute(makeListProductsInput())).rejects.toThrow();

        // Act
        wallClock.tick(500);
        const stillBackingOff = sut.execute(makeListProductsInput());
        await expect(stillBackingOff).rejects.toBeInstanceOf(CatalogUnavailableError);
        wallClock.tick(500);
        await sut.execute(makeListProductsInput());
        listProducts.mockRejectedValueOnce(new Error('falha 3'));
        await sut.execute(makeListProductsInput()).catch(() => undefined);
        wallClock.tick(500);
        await sut.execute(makeListProductsInput());

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(5);
      });
    });

    describe('edge cases', () => {
      it('makes one ERP call for 10 concurrent requests on a miss, and all get the same page', async () => {
        // Arrange
        const { sut, listProducts } = makeSut();

        // Act
        const results = await Promise.all(
          Array.from({ length: 10 }, () => sut.execute(makeListProductsInput())),
        );

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(new Set(results.map((result) => result.items.map((item) => item.id).join()))).toEqual(
          new Set(['a,b']),
        );
      });

      it('starts one background refresh for 10 concurrent requests on a stale entry', async () => {
        // Arrange
        const { sut, listProducts, cacheGet } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(2_000));

        // Act
        await Promise.all(Array.from({ length: 10 }, () => sut.execute(makeListProductsInput())));
        await flushBackground();

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(1);
      });

      it('rejects every request waiting on a shared fetch that fails', async () => {
        // Arrange
        const { sut, listProducts } = makeSut();
        listProducts.mockRejectedValue(new Error('ERP fora do ar'));

        // Act
        const results = await Promise.allSettled(
          Array.from({ length: 5 }, () => sut.execute(makeListProductsInput())),
        );

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(results.every((result) => result.status === 'rejected')).toBe(true);
      });
    });

    describe('happy path', () => {
      it('serves a fresh entry without calling the ERP and still reads stock', async () => {
        // Arrange
        const { sut, listProducts, findAvailability, cacheGet, lines } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(500));

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(cacheGet).toHaveBeenCalledWith(CACHE_KEY);
        expect(listProducts).not.toHaveBeenCalled();
        expect(findAvailability).toHaveBeenCalledWith(['a']);
        expect(result).toMatchObject({
          items: [{ id: 'a', availableQuantity: 12 }],
          totalItems: 1,
          cache: { outcome: 'hit', stale: false, ageMs: 500, freshnessRemainingMs: 500 },
        });
        expect(lines).toContainEqual(
          expect.objectContaining({
            event: 'products.listed',
            cache: 'hit',
            cacheAgeMs: 500,
            erpDurationMs: 0,
          }),
        );
      });

      it('serves a stale entry at once and stores the refreshed page in the background', async () => {
        // Arrange
        const { sut, listProducts, cacheGet, cacheSet, lines } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(2_000));

        // Act
        const result = await sut.execute(makeListProductsInput());
        await flushBackground();

        // Assert
        expect(result.items.map((item) => item.id)).toEqual(['a']);
        expect(result.cache).toEqual({
          outcome: 'stale',
          stale: true,
          ageMs: 2_000,
          freshnessRemainingMs: -1_000,
        });
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(cacheSet).toHaveBeenCalledWith(CACHE_KEY, { page: ERP_PAGE, cachedAt: T0 }, ENTRY_TTL_MS);
        expect(lines).toContainEqual(expect.objectContaining({ event: 'products.cache_refreshed' }));
      });

      it('revalidates an entry past stale-while-revalidate before answering', async () => {
        // Arrange
        const { sut, listProducts, cacheGet, lines } = makeSut();
        cacheGet.mockResolvedValue(makeEntry(20_000));

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(result.items.map((item) => item.id)).toEqual(['a', 'b']);
        expect(result.cache).toEqual({
          outcome: 'revalidated',
          stale: false,
          ageMs: 0,
          freshnessRemainingMs: 1_000,
        });
        expect(lines).toContainEqual(
          expect.objectContaining({ event: 'products.listed', cache: 'revalidated' }),
        );
      });

      it('on a miss reads the ERP and stores the entry with the strategy TTL', async () => {
        // Arrange
        const { sut, listProducts, cacheSet, lines } = makeSut();

        // Act
        const result = await sut.execute(makeListProductsInput());

        // Assert
        expect(listProducts).toHaveBeenCalledTimes(1);
        expect(cacheSet).toHaveBeenCalledWith(CACHE_KEY, { page: ERP_PAGE, cachedAt: T0 }, ENTRY_TTL_MS);
        expect(result.cache).toEqual({
          outcome: 'miss',
          stale: false,
          ageMs: 0,
          freshnessRemainingMs: 1_000,
        });
        expect(lines).toContainEqual(expect.objectContaining({ event: 'products.listed', cache: 'miss' }));
      });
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
      expect(result).toMatchObject({ items: [], totalItems: 2 });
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
        cache: { outcome: 'miss', stale: false, ageMs: 0, freshnessRemainingMs: 1_000 },
        timings: { totalMs: 0, erpMs: 0 },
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

  describe('metrics', () => {
    it('counts unavailable when there is neither ERP nor cache', async () => {
      // Arrange
      const { sut, listProducts, metric } = makeSut();
      listProducts.mockRejectedValue(new Error('ERP fora do ar'));

      // Act
      await sut.execute(makeListProductsInput()).catch(() => {});

      // Assert
      expect(await metric('catalog_cache_lookups_total', { outcome: 'unavailable' })).toBe(1);
    });

    it('counts stale when the catalog is served past its fresh time', async () => {
      // Arrange
      const { sut, cacheGet, metric } = makeSut();
      cacheGet.mockResolvedValue({ page: ERP_PAGE, cachedAt: T0 - STRATEGY.freshMs - 1 });

      // Act
      await sut.execute(makeListProductsInput());

      // Assert
      expect(await metric('catalog_cache_lookups_total', { outcome: 'stale' })).toBe(1);
    });

    it('counts hit when the catalog is fresh in the cache', async () => {
      // Arrange
      const { sut, cacheGet, metric } = makeSut();
      cacheGet.mockResolvedValue({ page: ERP_PAGE, cachedAt: T0 });

      // Act
      await sut.execute(makeListProductsInput());

      // Assert
      expect(await metric('catalog_cache_lookups_total', { outcome: 'hit' })).toBe(1);
    });
  });
});
