import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeErpProduct } from '../../../../test/helpers/erp-product.js';
import { createTestLogger } from '../../../../test/helpers/logger.js';
import type { ErpService } from '../../../infra/erp/index.js';
import { TimeoutError } from '../../../shared/async/with-timeout.js';
import {
  OutOfStockError,
  PriceChangedError,
  PricingUnavailableError,
  ProductNotFoundError,
} from '../errors.js';
import type { OrderRepository, PlacedOrder } from '../repositories/order.repository.js';
import { type PlaceOrderInput, PlaceOrderUseCase } from './place-order.use-case.js';

const ERP_TIMEOUT_MS = 100;
const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

// Default order: 2 × a (R$ 49.90) + 1 × b (R$ 89.90) = R$ 189.70.
const makePlaceOrderInput = (overrides: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
  items: [
    { productId: 'a', quantity: 2, expectedUnitPriceCents: 4990 },
    { productId: 'b', quantity: 1, expectedUnitPriceCents: 8990 },
  ],
  ...overrides,
});

const makePlacedOrder = (overrides: Partial<PlacedOrder> = {}): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  totalCents: 18970,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

type SutTypes = {
  sut: PlaceOrderUseCase;
  getProductsByIds: ReturnType<typeof vi.fn<ErpService['getProductsByIds']>>;
  placeOrder: ReturnType<typeof vi.fn<OrderRepository['placeOrder']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

const makeSut = (): SutTypes => {
  const getProductsByIds = vi
    .fn<ErpService['getProductsByIds']>()
    .mockResolvedValue([
      makeErpProduct({ id: 'a', priceCents: 4990 }),
      makeErpProduct({ id: 'b', priceCents: 8990 }),
    ]);
  const placeOrder = vi.fn<OrderRepository['placeOrder']>().mockResolvedValue(makePlacedOrder());
  const { logger, lines } = createTestLogger();
  const sut = new PlaceOrderUseCase({
    erp: { getProductsByIds },
    orders: { placeOrder },
    logger,
    erpTimeoutMs: ERP_TIMEOUT_MS,
    newId: () => ORDER_ID,
  });
  return { sut, getProductsByIds, placeOrder, lines };
};

describe('PlaceOrderUseCase', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('business rules', () => {
    it('rejects a product missing in the ERP, pointing at its item, without placing the order', async () => {
      // Arrange
      const { sut, getProductsByIds, placeOrder } = makeSut();
      getProductsByIds.mockResolvedValue([makeErpProduct({ id: 'a', priceCents: 4990 })]);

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

    it('rejects with PriceChangedError when the ERP price differs from the one the customer saw', async () => {
      // Arrange
      const { sut, getProductsByIds, placeOrder } = makeSut();
      getProductsByIds.mockResolvedValue([
        makeErpProduct({ id: 'a', priceCents: 4990 }),
        makeErpProduct({ id: 'b', priceCents: 9990 }),
      ]);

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
      const { sut, getProductsByIds, lines } = makeSut();
      getProductsByIds.mockResolvedValue([
        makeErpProduct({ id: 'a', priceCents: 3990 }),
        makeErpProduct({ id: 'b', priceCents: 8990 }),
      ]);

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

  describe('dependency failures', () => {
    it('fails with PricingUnavailableError (Retry-After 5) when the ERP fails, without placing the order', async () => {
      // Arrange
      const { sut, getProductsByIds, placeOrder, lines } = makeSut();
      const erpError = new Error('ERP fora do ar');
      getProductsByIds.mockRejectedValue(erpError);

      // Act
      const promise = sut.execute(makePlaceOrderInput());

      // Assert
      await expect(promise).rejects.toBeInstanceOf(PricingUnavailableError);
      await expect(promise).rejects.toMatchObject({
        code: 'PRICING_UNAVAILABLE',
        retryAfterSeconds: 5,
        cause: erpError,
      });
      expect(placeOrder).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'checkout.pricing_unavailable' }),
      );
    });

    it('fails with PricingUnavailableError at the deadline and aborts the ERP call', async () => {
      // Arrange
      vi.useFakeTimers();
      const { sut, getProductsByIds, placeOrder } = makeSut();
      let erpSignal: AbortSignal | undefined;
      getProductsByIds.mockImplementation((_ids, options) => {
        erpSignal = options?.signal;
        return new Promise(() => {});
      });

      // Act
      const promise = sut.execute(makePlaceOrderInput());
      const assertion = expect(promise).rejects.toMatchObject({
        code: 'PRICING_UNAVAILABLE',
        cause: expect.any(TimeoutError),
      });
      await vi.advanceTimersByTimeAsync(ERP_TIMEOUT_MS);

      // Assert
      await assertion;
      expect(erpSignal?.aborted).toBe(true);
      expect(placeOrder).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('asks the ERP once for every product of the order', async () => {
      // Arrange
      const { sut, getProductsByIds } = makeSut();

      // Act
      await sut.execute(makePlaceOrderInput());

      // Assert
      expect(getProductsByIds).toHaveBeenCalledTimes(1);
      expect(getProductsByIds).toHaveBeenCalledWith(
        ['a', 'b'],
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
  });

  describe('happy path', () => {
    it('places the order with the ERP price, the generated id and the summed total', async () => {
      // Arrange
      const { sut, placeOrder } = makeSut();

      // Act
      const result = await sut.execute(makePlaceOrderInput());

      // Assert
      expect(placeOrder).toHaveBeenCalledWith({
        orderId: ORDER_ID,
        totalCents: 18970,
        currency: 'BRL',
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
        ],
      });
      expect(result).toEqual(makePlacedOrder());
    });

    it('logs checkout.placed with orderId, itemCount and totalCents', async () => {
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
          itemCount: 2,
          totalCents: 18970,
        }),
      );
    });
  });
});
