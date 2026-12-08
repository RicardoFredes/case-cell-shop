import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { orderEventMessage, orderEventsHandler, relayOrderEvents } from '@test/helpers/order-events.js';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { deadLetterMessages, outboxEvents } from '@/infra/database/schema.js';
import { ErpInvoiceRejectedError, FakeErpService } from '@/infra/erp/index.js';
import { FakePaymentGateway } from '@/infra/payment/index.js';
import { MemoryQueue } from '@/infra/queue/index.js';
import { ORDER_PLACED, orders } from '@/modules/orders/index.js';

const PRODUCT = seedProduct(2);

describe('payment flow: order.placed → gateway → order.paid → invoicing', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: 5 }]);
  });
  afterEach(() => database.close());

  /** The real pipeline with a short retry policy; `payments` and `erp` are the fakes the test controls. */
  const makeSut = () => {
    const payments = new FakePaymentGateway();
    const erp = new FakeErpService();
    const app = createTestApp({ database, erp, payments, paymentTimeoutMs: 50 });
    const queue = new MemoryQueue({
      logger: app.deps.logger,
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
    });
    queue.consume(orderEventsHandler(app.useCases, app.deps.logger));
    const relay = new OutboxRelay({
      db: database.db,
      queue,
      logger: app.deps.logger,
      batchSize: 10,
      pollIntervalMs: 10,
      publishTimeoutMs: 1_000,
    });
    return { ...app, payments, erp, queue, relay };
  };

  const checkout = async ({ client }: ReturnType<typeof makeSut>) => {
    const res = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    return res.body.data.orderId;
  };

  const orderRow = async (orderId: string) => {
    const [row] = await database.db
      .select({ status: orders.status, paymentStatus: orders.paymentStatus, paymentId: orders.paymentId })
      .from(orders)
      .where(eq(orders.id, orderId));
    return row;
  };

  const eventsOf = (orderId: string) =>
    database.db
      .select({ type: outboxEvents.type, correlationId: outboxEvents.correlationId })
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, orderId))
      .orderBy(asc(outboxEvents.createdAt));

  describe('dependency failures', () => {
    it('authorizes on the redelivery when the gateway fails once, and invoices the order', async () => {
      // Arrange
      const sut = makeSut();
      const authorize = vi.spyOn(sut.payments, 'authorize').mockRejectedValueOnce(new Error('gateway fora'));
      const orderId = await checkout(sut);

      // Act
      await relayOrderEvents(sut.relay);
      await sut.queue.close();

      // Assert
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(await orderRow(orderId)).toMatchObject({ status: 'INVOICED', paymentStatus: 'AUTHORIZED' });
      expect(sut.payments.payments()).toHaveLength(1);
      expect(sut.lines).toContainEqual(
        expect.objectContaining({ event: 'payment.authorize_uncertain', orderId, reason: 'error' }),
      );
    });

    it('leaves the order PENDING and unpaid, with the message in the DLQ, when the gateway never answers', async () => {
      // Arrange
      const sut = makeSut();
      vi.spyOn(sut.payments, 'authorize').mockReturnValue(new Promise(() => {}));
      const orderId = await checkout(sut);

      // Act
      await sut.relay.runOnce();
      await vi.waitFor(
        async () => expect(await database.db.select().from(deadLetterMessages)).toHaveLength(1),
        {
          timeout: 2_000,
        },
      );
      await sut.queue.close();

      // Assert
      expect(await orderRow(orderId)).toEqual({ status: 'PENDING', paymentStatus: null, paymentId: null });
      expect(await eventsOf(orderId)).toHaveLength(1);
      expect(sut.erp.issuedInvoices()).toHaveLength(0);
      expect(await database.db.select().from(deadLetterMessages)).toEqual([
        expect.objectContaining({ type: 'order.placed', reason: 'max_attempts', attempts: 3 }),
      ]);
    });
  });

  describe('edge cases', () => {
    it('authorizes and invoices once when order.placed is delivered twice', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await checkout(sut);
      const placed = await orderEventMessage(database.db, orderId, ORDER_PLACED);

      // Act
      await relayOrderEvents(sut.relay);
      await sut.queue.publish(placed);
      await sut.queue.close();

      // Assert
      expect(sut.payments.payments()).toHaveLength(1);
      expect(sut.erp.issuedInvoices()).toHaveLength(1);
      expect((await eventsOf(orderId)).map((event) => event.type)).toEqual(['order.placed', 'order.paid']);
      expect(sut.lines).toContainEqual(expect.objectContaining({ event: 'order_event.duplicate', orderId }));
    });
  });

  describe('settlement', () => {
    it('cancels the authorization and returns the stock when the ERP rejects the invoice', async () => {
      // Arrange
      const sut = makeSut();
      vi.spyOn(sut.erp, 'createInvoice').mockRejectedValue(new ErpInvoiceRejectedError('pedido inválido'));
      const orderId = await checkout(sut);
      await relayOrderEvents(sut.relay);
      await sut.queue.close();

      // Act
      const result = await sut.useCases.settlePayments.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 1, failed: 0 });
      expect(await orderRow(orderId)).toMatchObject({ status: 'FAILED', paymentStatus: 'CANCELLED' });
      expect(sut.payments.payments()).toEqual([expect.objectContaining({ status: 'cancelled' })]);
      expect(sut.lines).toContainEqual(expect.objectContaining({ event: 'payment.cancelled', orderId }));
    });

    it('leaves the payment AUTHORIZED while the order is still PENDING', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await checkout(sut);
      await sut.useCases.authorizePayment.execute(
        await orderEventMessage(database.db, orderId, ORDER_PLACED),
      );

      // Act
      const result = await sut.useCases.settlePayments.runOnce();

      // Assert
      expect(result).toEqual({ captured: 0, cancelled: 0, failed: 0 });
      expect(await orderRow(orderId)).toMatchObject({ status: 'PENDING', paymentStatus: 'AUTHORIZED' });
    });

    it('captures the payment of an invoiced order once, whatever the number of cycles', async () => {
      // Arrange
      const sut = makeSut();
      const capture = vi.spyOn(sut.payments, 'capture');
      const orderId = await checkout(sut);
      await relayOrderEvents(sut.relay);
      await sut.queue.close();

      // Act
      const first = await sut.useCases.settlePayments.runOnce();
      const second = await sut.useCases.settlePayments.runOnce();

      // Assert
      expect([first.captured, second.captured]).toEqual([1, 0]);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(await orderRow(orderId)).toMatchObject({ status: 'INVOICED', paymentStatus: 'CAPTURED' });
      expect(sut.payments.payments()).toEqual([expect.objectContaining({ status: 'captured' })]);
    });
  });

  describe('happy path', () => {
    it('authorizes the payment, writes order.paid with the checkout correlation id and invoices the order', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await checkout(sut);

      // Act
      await relayOrderEvents(sut.relay);
      await sut.queue.close();

      // Assert
      const [payment] = sut.payments.payments();
      expect(payment).toMatchObject({
        status: 'authorized',
        request: { orderId, totalCents: PRODUCT.priceCents, currency: 'BRL' },
      });
      expect(await orderRow(orderId)).toEqual({
        status: 'INVOICED',
        paymentStatus: 'AUTHORIZED',
        paymentId: payment?.paymentId,
      });
      const [placed, paid] = await eventsOf(orderId);
      expect([placed?.type, paid?.type]).toEqual(['order.placed', 'order.paid']);
      expect(paid?.correlationId).toBe(placed?.correlationId);
      expect(sut.erp.issuedInvoices()).toHaveLength(1);
      expect(sut.lines).toContainEqual(expect.objectContaining({ event: 'payment.authorized', orderId }));
    });
  });
});
