import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import { ErpInvoiceRejectedError, type ErpService } from '@/infra/erp/index.js';
import { NonRetryableMessageError, type QueueMessage } from '@/infra/queue/index.js';
import type { OrderPaidEvent } from '@/modules/orders/events/order-paid.event.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';
import { HandleOrderPaidUseCase } from './handle-order-paid.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EVENT_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CORRELATION_ID = 'corr-1';

const makeEvent = (overrides: Partial<Record<keyof OrderPaidEvent, unknown>> = {}) => ({
  eventId: EVENT_ID,
  type: 'order.paid',
  version: 1,
  occurredAt: '2026-12-06T12:00:00.000Z',
  orderId: ORDER_ID,
  totalCents: 9980,
  currency: 'BRL',
  items: [{ productId: 'a', quantity: 2, unitPriceCents: 4990 }],
  paymentId: 'pay_1',
  ...overrides,
});

const makeMessage = (payload: unknown = makeEvent()): QueueMessage => ({
  id: EVENT_ID,
  type: 'order.paid',
  payload,
  correlationId: CORRELATION_ID,
});

const makePlacedOrder = (overrides: Partial<PlacedOrder> = {}): PlacedOrder => ({
  orderId: ORDER_ID,
  status: 'PENDING',
  paymentStatus: 'AUTHORIZED',
  totalCents: 9980,
  currency: 'BRL',
  createdAt: '2026-12-06T12:00:00.000Z',
  ...overrides,
});

const INVOICE_ID = 'nf-1';
const ERP_TIMEOUT_MS = 20;

const makeSut = () => {
  const orders = {
    findById: vi.fn<OrderRepository['findById']>().mockResolvedValue(makePlacedOrder()),
    claimInvoicing: vi.fn<OrderRepository['claimInvoicing']>().mockResolvedValue(true),
    markInvoiced: vi.fn<OrderRepository['markInvoiced']>().mockResolvedValue(true),
    markReconciling: vi.fn<OrderRepository['markReconciling']>().mockResolvedValue(true),
    markFailed: vi.fn<OrderRepository['markFailed']>().mockResolvedValue(true),
  };
  const createInvoice = vi.fn<ErpService['createInvoice']>().mockResolvedValue({ invoiceId: INVOICE_ID });
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const sut = new HandleOrderPaidUseCase({
    orders,
    erp: { createInvoice },
    erpTimeoutMs: ERP_TIMEOUT_MS,
    logger,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, findById: orders.findById, orders, createInvoice, lines, metric };
};

describe('HandleOrderPaidUseCase', () => {
  describe('invalid input', () => {
    it.each([
      ['a malformed payload', { orderId: 'not-a-uuid' }],
      ['an unknown version', makeEvent({ version: 2 })],
    ])('sends %s to the DLQ with order_event.invalid, without reading the order', async (_, payload) => {
      // Arrange
      const { sut, findById, lines } = makeSut();

      // Act
      const run = sut.execute(makeMessage(payload));

      // Assert
      await expect(run).rejects.toBeInstanceOf(NonRetryableMessageError);
      await expect(run).rejects.toMatchObject({ reason: 'invalid_payload' });
      expect(findById).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'order_event.invalid', messageId: EVENT_ID }),
      );
    });
  });

  describe('dependency failures', () => {
    it('rethrows a failure to claim the order without calling the ERP', async () => {
      // Arrange
      const { sut, orders, createInvoice } = makeSut();
      orders.claimInvoicing.mockRejectedValue(new Error('banco fora'));

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toThrow('banco fora');
      expect(createInvoice).not.toHaveBeenCalled();
    });

    it('logs the invoice id and rethrows when the issued invoice cannot be recorded', async () => {
      // Arrange
      const { sut, orders, lines } = makeSut();
      orders.markInvoiced.mockRejectedValue(new Error('banco fora'));

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toThrow('banco fora');
      expect(orders.markReconciling).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'error',
          event: 'order.outcome_not_recorded',
          orderId: ORDER_ID,
          outcome: 'INVOICED',
          invoiceId: INVOICE_ID,
        }),
      );
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'order.invoiced' }));
    });
  });

  describe('business rules', () => {
    it('sends an event whose order does not exist to the DLQ with order_event.order_not_found', async () => {
      // Arrange
      const { sut, findById, lines } = makeSut();
      findById.mockResolvedValue(null);

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).rejects.toMatchObject({
        name: 'NonRetryableMessageError',
        reason: 'order_not_found',
      });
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

    it('does not call the ERP when another delivery already claimed the order', async () => {
      // Arrange
      const { sut, orders, createInvoice, lines } = makeSut();
      orders.claimInvoicing.mockResolvedValue(false);

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(createInvoice).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'order_event.duplicate', orderId: ORDER_ID }),
      );
    });

    it('marks the order FAILED with our reason when the ERP rejects it', async () => {
      // Arrange
      const { sut, orders, createInvoice, lines } = makeSut();
      createInvoice.mockRejectedValue(new ErpInvoiceRejectedError('total difere da soma dos itens'));

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(orders.markFailed).toHaveBeenCalledWith(ORDER_ID, 'erp_rejected');
      expect(orders.markInvoiced).not.toHaveBeenCalled();
      expect(orders.markReconciling).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'order.invoice_rejected',
          orderId: ORDER_ID,
          reason: 'erp_rejected',
          erpMessage: 'total difere da soma dos itens',
        }),
      );
    });

    it('moves the order to RECONCILING, aborts the call and does not rethrow when the ERP times out', async () => {
      // Arrange
      const { sut, orders, createInvoice, lines } = makeSut();
      let signal: AbortSignal | undefined;
      createInvoice.mockImplementation((_, options) => {
        signal = options?.signal;
        return new Promise<never>(() => {});
      });

      // Act
      const run = sut.execute(makeMessage());

      // Assert
      await expect(run).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(true);
      expect(orders.markReconciling).toHaveBeenCalledWith(ORDER_ID, 'timeout');
      expect(orders.markFailed).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'order.invoice_uncertain', reason: 'timeout' }),
      );
    });

    it('moves the order to RECONCILING when the ERP fails technically', async () => {
      // Arrange
      const { sut, orders, createInvoice, lines } = makeSut();
      createInvoice.mockRejectedValue(new Error('conexão recusada'));

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(orders.markReconciling).toHaveBeenCalledWith(ORDER_ID, 'error');
      expect(orders.markFailed).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'order.invoice_uncertain', reason: 'error' }),
      );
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

    it('claims the order, invoices it with the event data and marks it INVOICED', async () => {
      // Arrange
      const { sut, orders, createInvoice, lines } = makeSut();

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(orders.claimInvoicing).toHaveBeenCalledWith(ORDER_ID);
      expect(createInvoice).toHaveBeenCalledWith(
        {
          orderId: ORDER_ID,
          items: [{ productId: 'a', quantity: 2, unitPriceCents: 4990 }],
          totalCents: 9980,
          currency: 'BRL',
        },
        { signal: expect.any(AbortSignal) },
      );
      expect(orders.markInvoiced).toHaveBeenCalledWith(ORDER_ID, INVOICE_ID);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'order.invoiced',
          orderId: ORDER_ID,
          invoiceId: INVOICE_ID,
          correlationId: CORRELATION_ID,
        }),
      );
    });
  });

  describe('metrics', () => {
    it('counts not_recorded when the outcome cannot be written', async () => {
      // Arrange
      const { sut, orders, metric } = makeSut();
      orders.markInvoiced.mockRejectedValue(new Error('banco fora'));

      // Act
      await sut.execute(makeMessage()).catch(() => {});

      // Assert
      expect(await metric('orders_invoicing_outcomes_total', { outcome: 'not_recorded' })).toBe(1);
      expect(await metric('orders_invoicing_outcomes_total', { outcome: 'invoiced' })).toBeUndefined();
    });

    it('counts uncertain when the ERP fails technically', async () => {
      // Arrange
      const { sut, createInvoice, metric } = makeSut();
      createInvoice.mockRejectedValue(new Error('ERP fora'));

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(await metric('orders_invoicing_outcomes_total', { outcome: 'uncertain' })).toBe(1);
    });

    it('counts invoiced once the invoice is recorded', async () => {
      // Arrange
      const { sut, metric } = makeSut();

      // Act
      await sut.execute(makeMessage());

      // Assert
      expect(await metric('orders_invoicing_outcomes_total', { outcome: 'invoiced' })).toBe(1);
    });
  });
});
