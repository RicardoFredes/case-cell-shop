import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { PaymentGateway } from '@/infra/payment/index.js';
import type { OrderRepository, PaymentToSettle } from '@/modules/orders/repositories/order.repository.js';
import { SettlePaymentsUseCase } from './settle-payments.use-case.js';

const BATCH_SIZE = 50;
const PAYMENT_TIMEOUT_MS = 20;

const makePayment = (overrides: Partial<PaymentToSettle> = {}): PaymentToSettle => ({
  orderId: 'order-1',
  paymentId: 'pay_1',
  action: 'capture',
  ...overrides,
});

const makeSut = (pending: PaymentToSettle[] = [makePayment()]) => {
  const orders = {
    findPaymentsToSettle: vi.fn<OrderRepository['findPaymentsToSettle']>().mockResolvedValue(pending),
    markPaymentCaptured: vi.fn<OrderRepository['markPaymentCaptured']>().mockResolvedValue(true),
    markPaymentCancelled: vi.fn<OrderRepository['markPaymentCancelled']>().mockResolvedValue(true),
  };
  const payments = {
    capture: vi.fn<PaymentGateway['capture']>().mockResolvedValue(),
    cancel: vi.fn<PaymentGateway['cancel']>().mockResolvedValue(),
  };
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const sut = new SettlePaymentsUseCase({
    orders,
    payments,
    paymentTimeoutMs: PAYMENT_TIMEOUT_MS,
    batchSize: BATCH_SIZE,
    logger,
    meter: telemetry.meter,
  });
  return { sut, orders, payments, lines, metric };
};

describe('SettlePaymentsUseCase', () => {
  describe('dependency failures', () => {
    it('keeps the payment AUTHORIZED and settles the next one when the gateway fails', async () => {
      // Arrange
      const { sut, orders, payments, lines } = makeSut([
        makePayment(),
        makePayment({ orderId: 'order-2', paymentId: 'pay_2' }),
      ]);
      payments.capture.mockRejectedValueOnce(new Error('gateway fora'));

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 1, cancelled: 0, failed: 1 });
      expect(orders.markPaymentCaptured).toHaveBeenCalledTimes(1);
      expect(orders.markPaymentCaptured).toHaveBeenCalledWith('order-2');
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'payment.settlement_failed',
          orderId: 'order-1',
          action: 'capture',
        }),
      );
    });

    it('counts a gateway timeout as failed without recording the capture', async () => {
      // Arrange
      const { sut, orders, payments, metric } = makeSut();
      payments.capture.mockReturnValue(new Promise(() => {}));

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 0, failed: 1 });
      expect(orders.markPaymentCaptured).not.toHaveBeenCalled();
      expect(await metric('orders_payment_settlements_total', { outcome: 'failed' })).toBe(1);
    });

    it('counts as failed a capture the gateway did but the database could not record', async () => {
      // Arrange
      const { sut, orders, lines } = makeSut();
      orders.markPaymentCaptured.mockRejectedValue(new Error('banco fora'));

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 0, failed: 1 });
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'payment.captured' }));
    });
  });

  describe('edge cases', () => {
    it('calls no gateway when there is nothing to settle', async () => {
      // Arrange
      const { sut, orders, payments } = makeSut([]);

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 0, failed: 0 });
      expect(orders.findPaymentsToSettle).toHaveBeenCalledWith(BATCH_SIZE);
      expect(payments.capture).not.toHaveBeenCalled();
      expect(payments.cancel).not.toHaveBeenCalled();
    });
  });

  describe('happy path', () => {
    it('cancels the authorization of a failed order and records it', async () => {
      // Arrange
      const { sut, orders, payments, lines } = makeSut([makePayment({ action: 'cancel' })]);

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 1, failed: 0 });
      expect(payments.cancel).toHaveBeenCalledWith('pay_1', { signal: expect.any(AbortSignal) });
      expect(payments.capture).not.toHaveBeenCalled();
      expect(orders.markPaymentCancelled).toHaveBeenCalledWith('order-1');
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'payment.cancelled',
          orderId: 'order-1',
          paymentId: 'pay_1',
        }),
      );
    });

    it('captures the payment of an invoiced order and records it', async () => {
      // Arrange
      const { sut, orders, payments, lines, metric } = makeSut();

      // Act
      const result = await sut.runOnce();

      // Assert
      expect(result).toEqual({ captured: 1, cancelled: 0, failed: 0 });
      expect(payments.capture).toHaveBeenCalledWith('pay_1', { signal: expect.any(AbortSignal) });
      expect(payments.cancel).not.toHaveBeenCalled();
      expect(orders.markPaymentCaptured).toHaveBeenCalledWith('order-1');
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'payment.captured',
          orderId: 'order-1',
          paymentId: 'pay_1',
        }),
      );
      expect(await metric('orders_payment_settlements_total', { outcome: 'captured' })).toBe(1);
    });
  });
});
