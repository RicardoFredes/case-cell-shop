import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import type { QueueMessage } from '@/infra/queue/index.js';
import type { OrderPlacedEvent } from '@/modules/orders/events/order-placed.event.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { HandleOrderPlacedUseCase } from './handle-order-placed.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EVENT_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CORRELATION_ID = 'corr-1';

const makeEvent = (overrides: Partial<Record<keyof OrderPlacedEvent, unknown>> = {}) => ({
  eventId: EVENT_ID,
  type: 'order.placed',
  version: 1,
  occurredAt: '2026-12-06T12:00:00.000Z',
  orderId: ORDER_ID,
  totalCents: 9980,
  currency: 'BRL',
  items: [{ productId: 'a', quantity: 2, unitPriceCents: 4990 }],
  ...overrides,
});

const makeMessage = (payload: unknown = makeEvent()): QueueMessage => ({
  id: EVENT_ID,
  type: 'order.placed',
  payload,
  correlationId: CORRELATION_ID,
});

const makePlacedOrder = (overrides: Partial<PlacedOrder> = {}): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  totalCents: 9980,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

const makeSut = () => {
  const findById = vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder());
  const { logger, lines } = createTestLogger();
  const sut = new HandleOrderPlacedUseCase({ orders: { findById }, logger });
  return { sut, findById, lines };
};

describe('HandleOrderPlacedUseCase', () => {
  describe('invalid input', () => {
    it.each([
      ['a malformed payload', { orderId: 'not-a-uuid' }],
      ['an unknown version', makeEvent({ version: 2 })],
    ])('drops %s with order_event.invalid, without reading the order', async (_, payload) => {
      // Arrange
      const { sut, findById, lines } = makeSut();

      // Act
      await sut.execute(makeMessage(payload));

      // Assert
      expect(findById).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'order_event.invalid', messageId: EVENT_ID }),
      );
    });
  });

  describe('business rules', () => {
    it('drops an event whose order does not exist with order_event.order_not_found', async () => {
      // Arrange
      const { sut, findById, lines } = makeSut();
      findById.mockResolvedValue(null);

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'order_event.order_not_found', orderId: ORDER_ID }),
      );
    });

    it('ignores a redelivered event for an order already past PENDING (order_event.duplicate)', async () => {
      // Arrange
      const { sut, findById, lines } = makeSut();
      findById.mockResolvedValue(makePlacedOrder({ status: 'INVOICED' }));

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'order_event.duplicate', orderId: ORDER_ID, status: 'INVOICED' }),
      );
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'order_event.received' }));
    });
  });

  describe('happy path', () => {
    it('receives a PENDING order and logs with the correlation id of the checkout', async () => {
      // Arrange
      const { sut, findById, lines } = makeSut();

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(findById).toHaveBeenCalledWith(ORDER_ID);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'order_event.received',
          orderId: ORDER_ID,
          eventId: EVENT_ID,
          correlationId: CORRELATION_ID,
        }),
      );
    });
  });
});
