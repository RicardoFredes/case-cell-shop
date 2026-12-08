import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { ProductPriceReader } from '@/modules/inventory/index.js';
import {
  IdempotencyKeyReusedError,
  OutOfStockError,
  PriceChangedError,
  PricingUnavailableError,
  ProductNotFoundError,
} from '@/modules/orders/errors.js';
import type {
  OrderRepository,
  PlacedOrder,
  StoredOrder,
} from '@/modules/orders/repositories/order.repository.js';
import { type PlaceOrderInput, PlaceOrderUseCase } from './place-order.use-case.js';

const MAX_STALE_MS = 900_000;
const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EVENT_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CORRELATION_ID = 'corr-1';

// Default order: 2 × a (R$ 49.90) + 1 × b (R$ 89.90) = R$ 189.70.
const makePlaceOrderInput = (overrides: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
  idempotencyKey: 'key-1',
  items: [
    { productId: 'a', quantity: 2, expectedUnitPriceCents: 4990 },
    { productId: 'b', quantity: 1, expectedUnitPriceCents: 8990 },
  ],
  correlationId: CORRELATION_ID,
  ...overrides,
});

const makePlacedOrder = (overrides: Partial<PlacedOrder> = {}): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  paymentStatus: null,
  totalCents: 18970,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

const makeStoredOrder = (overrides: Partial<StoredOrder> = {}): StoredOrder => ({
  ...makePlacedOrder(),
  requestHash: 'hash-of-another-request',
  ...overrides,
});

type SutTypes = {
  sut: PlaceOrderUseCase;
  findPrices: ReturnType<typeof vi.fn<ProductPriceReader['findPrices']>>;
  findByIdempotencyKey: ReturnType<typeof vi.fn<OrderRepository['findByIdempotencyKey']>>;
  placeOrder: ReturnType<typeof vi.fn<OrderRepository['placeOrder']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
  metric: ReturnType<typeof createTestTelemetry>['metric'];
};

/** A mirror synced within the tolerance, holding the given prices. */
const makePrices = (prices: Record<string, number> = { a: 4990, b: 8990 }) => ({
  stale: false,
  prices: new Map(Object.entries(prices)),
});

const makeSut = (): SutTypes => {
  const findPrices = vi.fn<ProductPriceReader['findPrices']>().mockResolvedValue(makePrices());
  const findByIdempotencyKey = vi.fn<OrderRepository['findByIdempotencyKey']>().mockResolvedValue(null);
  const placeOrder = vi
    .fn<OrderRepository['placeOrder']>()
    .mockResolvedValue({ order: makePlacedOrder(), replayed: false, eventId: EVENT_ID });
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const sut = new PlaceOrderUseCase({
    prices: { findPrices },
    orders: { findByIdempotencyKey, placeOrder },
    logger,
    maxStaleMs: MAX_STALE_MS,
    newId: () => ORDER_ID,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, findPrices, findByIdempotencyKey, placeOrder, lines, metric };
};

describe('PlaceOrderUseCase', () => {
  describe('business rules', () => {
    it('rejects a product missing in the mirror, pointing at its item, without placing the order', async () => {
      // Arrange
      const { sut, findPrices, placeOrder } = makeSut();
      findPrices.mockResolvedValue(makePrices({ a: 4990 }));

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBeInstanceOf(ProductNotFoundError);
      await expect(promise).rejects.toMatchObject({
        code: 'PRODUCT_NOT_FOUND',
        errors: [expect.objectContaining({ field: 'items.1.productId' })],
      });
      expect(placeOrder).not.toHaveBeenCalled();
    });

    it('rejects with PriceChangedError when the mirrored price differs from the one the customer saw', async () => {
      // Arrange
      const { sut, findPrices, placeOrder } = makeSut();
      findPrices.mockResolvedValue(makePrices({ a: 4990, b: 9990 }));

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBeInstanceOf(PriceChangedError);
      await expect(promise).rejects.toMatchObject({
        code: 'PRICE_CHANGED',
        errors: [expect.objectContaining({ field: 'items.1.expectedUnitPriceCents' })],
        changes: [{ productId: 'b', expectedUnitPriceCents: 8990, currentUnitPriceCents: 9990 }],
      });
      expect(placeOrder).not.toHaveBeenCalled();
    });

    it('logs checkout.price_changed with the affected products', async () => {
      // Arrange
      const { sut, findPrices, lines } = makeSut();
      findPrices.mockResolvedValue(makePrices({ a: 3990, b: 8990 }));

      // Act
      await sut.execute(makePlaceOrderInput()).catch(() => undefined);

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'info', event: 'checkout.price_changed', productIds: ['a'] }),
      );
    });

    it('propagates OutOfStockError from the repository unchanged and logs checkout.out_of_stock', async () => {
      // Arrange
      const { sut, placeOrder, lines } = makeSut();
      const outOfStock = new OutOfStockError([{ index: 1, productId: 'b' }]);
      placeOrder.mockRejectedValue(outOfStock);

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBe(outOfStock);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'checkout.out_of_stock', productIds: ['b'] }),
      );
    });
  });

  describe('idempotency', () => {
    /** Hash the use case sends for an input, read from the repository call. */
    const requestHashOf = async (input: PlaceOrderInput) => {
      const { sut, placeOrder } = makeSut();
      await sut.execute(input);
      return placeOrder.mock.calls[0]?.[0].requestHash;
    };

    it('rejects a known key with a different body, without reading prices or placing the order', async () => {
      // Arrange
      const { sut, findByIdempotencyKey, findPrices, placeOrder, lines } = makeSut();
      findByIdempotencyKey.mockResolvedValue(makeStoredOrder());

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
      expect(findPrices).not.toHaveBeenCalled();
      expect(placeOrder).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'checkout.idempotency_key_reused' }),
      );
    });

    it('propagates IdempotencyKeyReusedError from a concurrent request and logs it', async () => {
      // Arrange
      const { sut, placeOrder, lines } = makeSut();
      const reused = new IdempotencyKeyReusedError();
      placeOrder.mockRejectedValue(reused);

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBe(reused);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'checkout.idempotency_key_reused' }),
      );
    });

    it('replays a known key with the same body, without reading prices or placing the order', async () => {
      // Arrange
      const requestHash = await requestHashOf(makePlaceOrderInput());
      const { sut, findByIdempotencyKey, findPrices, placeOrder, lines } = makeSut();
      findByIdempotencyKey.mockResolvedValue(makeStoredOrder({ requestHash }));

      // Act
      const result = await sut.execute(makePlaceOrderInput());

      // Assert
      expect(result).toEqual({ order: makePlacedOrder(), replayed: true });
      expect(findPrices).not.toHaveBeenCalled();
      expect(placeOrder).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'info', event: 'checkout.replayed', orderId: ORDER_ID }),
      );
    });

    it('logs checkout.replayed instead of checkout.placed when a concurrent request won the key', async () => {
      // Arrange
      const { sut, placeOrder, lines } = makeSut();
      placeOrder.mockResolvedValue({ order: makePlacedOrder(), replayed: true });

      // Act
      const result = await sut.execute(makePlaceOrderInput());

      // Assert
      expect(result.replayed).toBe(true);
      expect(lines).toContainEqual(expect.objectContaining({ event: 'checkout.replayed' }));
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'checkout.placed' }));
    });

    it('hashes the same items to the same value regardless of field order', async () => {
      // Arrange
      const reordered = makePlaceOrderInput({
        items: [
          { expectedUnitPriceCents: 4990, quantity: 2, productId: 'a' },
          { expectedUnitPriceCents: 8990, quantity: 1, productId: 'b' },
        ],
      });

      // Act
      const [original, sameItems] = await Promise.all([
        requestHashOf(makePlaceOrderInput()),
        requestHashOf(reordered),
      ]);

      // Assert
      expect(sameItems).toBe(original);
    });

    it('hashes a different quantity to a different value', async () => {
      // Arrange
      const changed = makePlaceOrderInput({
        items: [
          { productId: 'a', quantity: 3, expectedUnitPriceCents: 4990 },
          { productId: 'b', quantity: 1, expectedUnitPriceCents: 8990 },
        ],
      });

      // Act
      const [original, other] = await Promise.all([
        requestHashOf(makePlaceOrderInput()),
        requestHashOf(changed),
      ]);

      // Assert
      expect(other).not.toBe(original);
    });
  });

  describe('dependency failures', () => {
    it('fails with PricingUnavailableError (Retry-After 5) when the mirror is stale, without placing the order', async () => {
      // Arrange
      const { sut, findPrices, placeOrder, lines } = makeSut();
      findPrices.mockResolvedValue({ ...makePrices(), stale: true });

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBeInstanceOf(PricingUnavailableError);
      await expect(promise).rejects.toMatchObject({ code: 'PRICING_UNAVAILABLE', retryAfterSeconds: 5 });
      expect(placeOrder).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'checkout.pricing_unavailable',
          reason: 'mirror_stale',
        }),
      );
    });
  });

  describe('edge cases', () => {
    it('reads the prices once for every product of the order, with the outage tolerance', async () => {
      // Arrange
      const { sut, findPrices } = makeSut();

      // Act
      await sut.execute(makePlaceOrderInput());

      // Assert
      expect(findPrices).toHaveBeenCalledTimes(1);
      expect(findPrices).toHaveBeenCalledWith(['a', 'b'], MAX_STALE_MS);
    });
  });

  describe('happy path', () => {
    it('places the order with the mirrored price, the generated id, the summed total, the correlationId and the trace', async () => {
      // Arrange
      const { sut, placeOrder } = makeSut();

      // Act
      const result = await sut.execute(makePlaceOrderInput());

      // Assert
      expect(placeOrder).toHaveBeenCalledWith({
        orderId: ORDER_ID,
        idempotencyKey: 'key-1',
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        totalCents: 18970,
        currency: 'BRL',
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
        ],
        correlationId: CORRELATION_ID,
        traceContext: { traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) },
      });
      expect(result).toEqual({ order: makePlacedOrder(), replayed: false, eventId: EVENT_ID });
    });

    it('logs checkout.placed with orderId, eventId, itemCount and totalCents', async () => {
      // Arrange
      const { sut, lines } = makeSut();

      // Act
      await sut.execute(makePlaceOrderInput());

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'checkout.placed',
          orderId: ORDER_ID,
          eventId: EVENT_ID,
          itemCount: 2,
          totalCents: 18970,
        }),
      );
    });
  });

  describe('metrics', () => {
    it.each<[string, (sut: SutTypes) => void]>([
      [
        'pricing_unavailable',
        ({ findPrices }) => findPrices.mockResolvedValue({ ...makePrices(), stale: true }),
      ],
      ['product_not_found', ({ findPrices }) => findPrices.mockResolvedValue(makePrices({ a: 4990 }))],
      ['price_changed', ({ findPrices }) => findPrices.mockResolvedValue(makePrices({ a: 5990, b: 8990 }))],
      [
        'out_of_stock',
        ({ placeOrder }) => placeOrder.mockRejectedValue(new OutOfStockError([{ index: 0, productId: 'a' }])),
      ],
      [
        'idempotency_key_reused',
        ({ placeOrder }) => placeOrder.mockRejectedValue(new IdempotencyKeyReusedError()),
      ],
      ['error', ({ placeOrder }) => placeOrder.mockRejectedValue(new Error('banco fora'))],
      [
        'replayed',
        ({ placeOrder }) => placeOrder.mockResolvedValue({ order: makePlacedOrder(), replayed: true }),
      ],
      ['placed', () => {}],
    ])('counts %s in checkout.results', async (outcome, arrange) => {
      // Arrange
      const sutTypes = makeSut();
      arrange(sutTypes);

      // Act
      await sutTypes.sut.execute(makePlaceOrderInput()).catch(() => {});

      // Assert
      expect(await sutTypes.metric('checkout_results_total', { outcome })).toBe(1);
    });
  });
});
