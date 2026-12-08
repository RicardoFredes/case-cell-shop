import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { PaymentGateway } from '@/infra/payment/index.js';
import { NonRetryableMessageError, type QueueMessage } from '@/infra/queue/index.js';
import type { OrderPlacedEvent } from '@/modules/orders/events/order-placed.event.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { TimeoutError } from '@/shared/async/with-timeout.js';
import { AuthorizePaymentUseCase } from './authorize-payment.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EVENT_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CORRELATION_ID = 'corr-1';
const PAYMENT_ID = 'pay_1';
const NOW = '2026-12-06T12:00:05.000Z';
const PAYMENT_TIMEOUT_MS = 20;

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
  paymentStatus: null,
  totalCents: 9980,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

const makeSut = () => {
  const orders = {
    findById: vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder()),
    markPaymentAuthorized: vi.fn<OrderRepository['markPaymentAuthorized']>().mockResolvedValue(true),
  };
  const authorize = vi.fn<PaymentGateway['authorize']>().mockResolvedValue({ paymentId: PAYMENT_ID });
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const sut = new AuthorizePaymentUseCase({
    orders,
    payments: { authorize },
    paymentTimeoutMs: PAYMENT_TIMEOUT_MS,
    logger,
    now: () => new Date(NOW),
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, orders, authorize, lines, metric };
};

describe('AuthorizePaymentUseCase', () => {
  describe('invalid input', () => {
    it.each([
      ['a malformed payload', { orderId: 'not-a-uuid' }],
      ['an unknown version', makeEvent({ version: 2 })],
    ])('sends %s to the DLQ with order_event.invalid, without reading the order', async (_, payload) => {
      // Arrange
      const { sut, orders, authorize, lines } = makeSut();

      // Act
      const run = sut.execute(makeMessage(payload));

      // Assert
      await expect(run).rejects.toBeInstanceOf(NonRetryableMessageError);
      await expect(run).rejects.toMatchObject({ reason: 'invalid_payload' });
      expect(orders.findById).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'order_event.invalid', messageId: EVENT_ID }),
      );
    });
  });

  describe('business rules', () => {
    it('sends an event whose order does not exist to the DLQ with order_event.order_not_found', async () => {
      // Arrange
      const { sut, orders, authorize, lines } = makeSut();
      orders.findById.mockResolvedValue(null);

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toMatchObject({
        name: 'NonRetryableMessageError',
        reason: 'order_not_found',
      });
      expect(authorize).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'order_event.order_not_found', orderId: ORDER_ID }),
      );
    });

    it.each([
      ['already has a payment', makePlacedOrder({ paymentStatus: 'AUTHORIZED' })],
      ['already left PENDING', makePlacedOrder({ status: 'FAILED' })],
    ])('skips the gateway with order_event.duplicate when the order %s', async (_, order) => {
      // Arrange
      const { sut, orders, authorize, lines } = makeSut();
      orders.findById.mockResolvedValue(order);

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(authorize).not.toHaveBeenCalled();
      expect(orders.markPaymentAuthorized).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'info', event: 'order_event.duplicate', orderId: ORDER_ID }),
      );
    });
  });

  describe('dependency failures', () => {
    it('rethrows a gateway timeout as uncertain, recording nothing, so the queue retries', async () => {
      // Arrange
      const { sut, orders, authorize, lines, metric } = makeSut();
      authorize.mockReturnValue(new Promise(() => {}));

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toBeInstanceOf(TimeoutError);
      expect(orders.markPaymentAuthorized).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'payment.authorize_uncertain',
          orderId: ORDER_ID,
          reason: 'timeout',
        }),
      );
      expect(await metric('orders_payment_outcomes_total', { outcome: 'uncertain' })).toBe(1);
    });

    it('rethrows a gateway error as uncertain, recording nothing', async () => {
      // Arrange
      const { sut, orders, authorize, lines } = makeSut();
      authorize.mockRejectedValue(new Error('gateway fora'));

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toThrow('gateway fora');
      expect(orders.markPaymentAuthorized).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'payment.authorize_uncertain', reason: 'error' }),
      );
    });

    it('rethrows a failure to record the authorization without logging payment.authorized', async () => {
      // Arrange
      const { sut, orders, lines } = makeSut();
      orders.markPaymentAuthorized.mockRejectedValue(new Error('banco fora'));

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toThrow('banco fora');
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'payment.authorized' }));
    });
  });

  describe('edge cases', () => {
    it('logs nothing as authorized when a concurrent delivery recorded the payment first', async () => {
      // Arrange
      const { sut, orders, lines, metric } = makeSut();
      orders.markPaymentAuthorized.mockResolvedValue(false);

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'payment.authorized' }));
      expect(await metric('orders_payment_outcomes_total', { outcome: 'authorized' })).toBeUndefined();
    });
  });

  describe('happy path', () => {
    it('authorizes the order total at the gateway with the order id as the key', async () => {
      // Arrange
      const { sut, authorize } = makeSut();

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(authorize).toHaveBeenCalledWith(
        { orderId: ORDER_ID, totalCents: 9980, currency: 'BRL' },
        { signal: expect.any(AbortSignal) },
      );
    });

    it('records the authorization with an order.paid event that repeats the order.placed data', async () => {
      // Arrange
      const { sut, orders, lines, metric } = makeSut();

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(orders.markPaymentAuthorized).toHaveBeenCalledWith(
        ORDER_ID,
        expect.objectContaining({
          paymentId: PAYMENT_ID,
          correlationId: CORRELATION_ID,
          event: {
            eventId: expect.not.stringMatching(EVENT_ID),
            type: 'order.paid',
            version: 1,
            occurredAt: NOW,
            orderId: ORDER_ID,
            totalCents: 9980,
            currency: 'BRL',
            items: [{ productId: 'a', quantity: 2, unitPriceCents: 4990 }],
            paymentId: PAYMENT_ID,
          },
        }),
      );
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'payment.authorized',
          orderId: ORDER_ID,
          paymentId: PAYMENT_ID,
          correlationId: CORRELATION_ID,
        }),
      );
      expect(await metric('orders_payment_outcomes_total', { outcome: 'authorized' })).toBe(1);
    });
  });
});
