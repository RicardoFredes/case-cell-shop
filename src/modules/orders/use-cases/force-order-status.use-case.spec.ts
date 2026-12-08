import { describe, expect, it, vi } from 'vitest';
import { OrderNotFoundError, OrderNotPendingError } from '@/modules/orders/errors.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { ForceOrderStatusUseCase } from './force-order-status.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const makePlacedOrder = (): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  paymentStatus: null,
  totalCents: 9980,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
});

const makeSut = () => {
  const orders = {
    findById: vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder()),
    markInvoiced: vi.fn<OrderRepository['markInvoiced']>().mockResolvedValue(true),
    markReconciling: vi.fn<OrderRepository['markReconciling']>().mockResolvedValue(true),
    markFailed: vi.fn<OrderRepository['markFailed']>().mockResolvedValue(true),
  };
  return { sut: new ForceOrderStatusUseCase({ orders }), orders };
};

describe('ForceOrderStatusUseCase', () => {
  it('throws OrderNotFoundError for an unknown order', async () => {
    // Arrange
    const { sut, orders } = makeSut();
    orders.findById.mockResolvedValue(null);

    // Act
    const promise = sut.execute({ orderId: ORDER_ID, status: 'FAILED' });

    // Assert
    await expect(promise).rejects.toBeInstanceOf(OrderNotFoundError);
    expect(orders.markFailed).not.toHaveBeenCalled();
  });

  it('throws OrderNotPendingError when the transition changes nothing', async () => {
    // Arrange
    const { sut, orders } = makeSut();
    orders.markReconciling.mockResolvedValue(false);

    // Act
    const promise = sut.execute({ orderId: ORDER_ID, status: 'RECONCILING' });

    // Assert
    await expect(promise).rejects.toBeInstanceOf(OrderNotPendingError);
    await expect(promise).rejects.toMatchObject({ code: 'ORDER_NOT_PENDING', status: 409 });
  });

  it.each([
    ['FAILED', 'markFailed', 'devtools'],
    ['RECONCILING', 'markReconciling', 'devtools'],
    ['INVOICED', 'markInvoiced', expect.stringMatching(/^devtools-[0-9a-f-]{36}$/)],
  ] as const)('forces %s through %s', async (status, method, argument) => {
    // Arrange
    const { sut, orders } = makeSut();

    // Act
    const result = await sut.execute({ orderId: ORDER_ID, status });

    // Assert
    expect(orders[method]).toHaveBeenCalledWith(ORDER_ID, argument);
    expect(result).toEqual({ orderId: ORDER_ID, status });
  });
});
