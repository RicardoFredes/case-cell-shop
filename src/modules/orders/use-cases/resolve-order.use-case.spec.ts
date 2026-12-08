import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import { OrderNotFoundError, OrderNotUncertainError } from '@/modules/orders/errors.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { ResolveOrderUseCase } from './resolve-order.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const makePlacedOrder = (): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'INVOICED',
  paymentStatus: null,
  totalCents: 1000,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
});

type SutTypes = {
  sut: ResolveOrderUseCase;
  findById: ReturnType<typeof vi.fn<OrderRepository['findById']>>;
  resolveInvoiced: ReturnType<typeof vi.fn<OrderRepository['resolveInvoiced']>>;
  resolveFailed: ReturnType<typeof vi.fn<OrderRepository['resolveFailed']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

const makeSut = (): SutTypes => {
  const { logger, lines } = createTestLogger();
  const findById = vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder());
  const resolveInvoiced = vi.fn<OrderRepository['resolveInvoiced']>().mockResolvedValue(true);
  const resolveFailed = vi.fn<OrderRepository['resolveFailed']>().mockResolvedValue(true);
  const sut = new ResolveOrderUseCase({ orders: { findById, resolveInvoiced, resolveFailed }, logger });
  return { sut, findById, resolveInvoiced, resolveFailed, lines };
};

describe('ResolveOrderUseCase', () => {
  describe('business rules', () => {
    it('fails with OrderNotFoundError when the order does not exist', async () => {
      // Arrange
      const { sut, findById, resolveFailed, lines } = makeSut();
      resolveFailed.mockResolvedValue(false);
      findById.mockResolvedValue(null);

      // Act
      const promise = sut.execute({ orderId: ORDER_ID, status: 'FAILED', note: 'sem nota no ERP' });

      // Assert
      await expect(promise).rejects.toBeInstanceOf(OrderNotFoundError);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'ops.action' }));
    });

    it('fails with OrderNotUncertainError when the order already has an outcome', async () => {
      // Arrange
      const { sut, resolveFailed, lines } = makeSut();
      resolveFailed.mockResolvedValue(false);

      // Act
      const promise = sut.execute({ orderId: ORDER_ID, status: 'FAILED', note: 'sem nota no ERP' });

      // Assert
      await expect(promise).rejects.toBeInstanceOf(OrderNotUncertainError);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'ops.action' }));
    });
  });

  describe('happy path', () => {
    it('resolves as INVOICED with the given invoice and the manual reason', async () => {
      // Arrange
      const { sut, resolveInvoiced, resolveFailed } = makeSut();

      // Act
      await sut.execute({ orderId: ORDER_ID, status: 'INVOICED', invoiceId: 'NF-1' });

      // Assert
      expect(resolveInvoiced).toHaveBeenCalledWith(ORDER_ID, 'NF-1', 'manual');
      expect(resolveFailed).not.toHaveBeenCalled();
    });

    it('resolves as FAILED with the manual reason and logs the note', async () => {
      // Arrange
      const { sut, resolveFailed, resolveInvoiced, lines } = makeSut();

      // Act
      await sut.execute({ orderId: ORDER_ID, status: 'FAILED', note: 'sem nota no ERP' });

      // Assert
      expect(resolveFailed).toHaveBeenCalledWith(ORDER_ID, 'manual');
      expect(resolveInvoiced).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({
          event: 'ops.action',
          action: 'order.resolve_failed',
          targetType: 'order',
          targetId: ORDER_ID,
          note: 'sem nota no ERP',
        }),
      );
    });
  });
});
