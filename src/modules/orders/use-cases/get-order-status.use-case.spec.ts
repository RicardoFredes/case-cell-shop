import { describe, expect, it, vi } from 'vitest';
import { OrderNotFoundError } from '@/modules/orders/errors.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { GetOrderStatusUseCase } from './get-order-status.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const makePlacedOrder = (overrides: Partial<PlacedOrder> = {}): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  paymentStatus: null,
  totalCents: 18970,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

type SutTypes = {
  sut: GetOrderStatusUseCase;
  findById: ReturnType<typeof vi.fn<OrderRepository['findById']>>;
};

const makeSut = (): SutTypes => {
  const findById = vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder());
  const sut = new GetOrderStatusUseCase({ orders: { findById } });
  return { sut, findById };
};

describe('GetOrderStatusUseCase', () => {
  it('throws OrderNotFoundError for an unknown order', async () => {
    // Arrange
    const { sut, findById } = makeSut();
    findById.mockResolvedValue(null);

    // Act
    const promise = sut.execute({ orderId: ORDER_ID });

    // Assert
    await expect(promise).rejects.toBeInstanceOf(OrderNotFoundError);
    await expect(promise).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });
  });

  it('returns the order read by its id', async () => {
    // Arrange
    const { sut, findById } = makeSut();

    // Act
    const order = await sut.execute({ orderId: ORDER_ID });

    // Assert
    expect(findById).toHaveBeenCalledWith(ORDER_ID);
    expect(order).toEqual(makePlacedOrder());
  });
});
