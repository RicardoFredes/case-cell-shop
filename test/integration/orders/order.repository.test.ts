import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@test/helpers/database.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { productStock, seedStock, sellableStock } from '@/modules/inventory/index.js';
import {
  DrizzleOrderRepository,
  IdempotencyKeyReusedError,
  type NewOrder,
  ORDER_PAID,
  OrderPaidEventSchema,
  OrderPlacedEventSchema,
  OutOfStockError,
  orderItems,
  orders,
  type PaymentAuthorizationRecord,
} from '@/modules/orders/index.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_ORDER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

// Default order: 2 × a (R$ 49.90) + 1 × b (R$ 89.90).
const makeNewOrder = (overrides: Partial<NewOrder> = {}): NewOrder => ({
  orderId: ORDER_ID,
  idempotencyKey: 'key-1',
  requestHash: 'hash-1',
  totalCents: 18970,
  currency: 'BRL',
  items: [
    { productId: 'a', quantity: 2, unitPriceCents: 4990 },
    { productId: 'b', quantity: 1, unitPriceCents: 8990 },
  ],
  correlationId: 'corr-1',
  ...overrides,
});

describe('DrizzleOrderRepository', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: 'a', onHand: 10 },
      { productId: 'b', onHand: 1 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleOrderRepository(database.db) });

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  const countOrders = async () => (await database.db.select().from(orders)).length;
  const countEvents = async () => (await database.db.select().from(outboxEvents)).length;

  describe('business rules', () => {
    it('rejects an item without enough stock and reserves nothing from the other items', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 2, unitPriceCents: 8990 },
        ],
      });

      // Act
      const promise = sut.placeOrder(order);

      // Assert
      await expect(promise).rejects.toBeInstanceOf(OutOfStockError);
      await expect(promise).rejects.toMatchObject({ unavailable: [{ index: 1, productId: 'b' }] });
      expect(await availableOf('a')).toBe(10);
      expect(await availableOf('b')).toBe(1);
      expect(await countOrders()).toBe(0);
      expect(await database.db.select().from(orderItems)).toHaveLength(0);
      expect(await countEvents()).toBe(0);
    });

    it('treats a product without a stock row as out of stock', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [{ productId: 'sem-estoque', quantity: 1, unitPriceCents: 1000 }],
      });

      // Act
      const promise = sut.placeOrder(order);

      // Assert
      await expect(promise).rejects.toMatchObject({ unavailable: [{ index: 0, productId: 'sem-estoque' }] });
      expect(await countOrders()).toBe(0);
    });
  });

  describe('idempotency', () => {
    it('rejects a key already used with a different body and leaves the stock intact', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const promise = sut.placeOrder(makeNewOrder({ orderId: OTHER_ORDER_ID, requestHash: 'hash-2' }));

      // Assert
      await expect(promise).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
      expect(await availableOf('a')).toBe(8);
      expect(await countOrders()).toBe(1);
      expect(await countEvents()).toBe(1);
    });

    it('returns null for an unknown key', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const found = await sut.findByIdempotencyKey('unknown');

      // Assert
      expect(found).toBeNull();
    });

    it('finds the order and its request hash by key', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const found = await sut.findByIdempotencyKey('key-1');

      // Assert
      expect(found).toEqual({
        orderId: ORDER_ID,
        status: 'PENDING',
        paymentStatus: null,
        totalCents: 18970,
        currency: 'BRL',
        createdAt: expect.any(String),
        requestHash: 'hash-1',
      });
    });

    it('replays the stored order for the same key and body without reserving again', async () => {
      // Arrange
      const { sut } = makeSut();
      const first = await sut.placeOrder(makeNewOrder());

      // Act
      const second = await sut.placeOrder(makeNewOrder({ orderId: OTHER_ORDER_ID }));

      // Assert
      expect(second).toEqual({ order: first.order, replayed: true });
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
      expect(await countOrders()).toBe(1);
      expect(await countEvents()).toBe(1);
    });
  });

  describe('reading', () => {
    it('returns null for an unknown order id', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const found = await sut.findById(OTHER_ORDER_ID);

      // Assert
      expect(found).toBeNull();
    });

    it('finds a placed order by its id', async () => {
      // Arrange
      const { sut } = makeSut();
      const { order } = await sut.placeOrder(makeNewOrder());

      // Act
      const found = await sut.findById(ORDER_ID);

      // Assert
      expect(found).toEqual(order);
    });
  });

  describe('invoicing', () => {
    const orderRow = async () => {
      const [row] = await database.db
        .select({
          status: orders.status,
          invoicingStartedAt: orders.invoicingStartedAt,
          invoiceId: orders.invoiceId,
          statusReason: orders.statusReason,
        })
        .from(orders)
        .where(eq(orders.id, ORDER_ID));
      return row;
    };

    it('claims invoicing only once', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const first = await sut.claimInvoicing(ORDER_ID);
      const second = await sut.claimInvoicing(ORDER_ID);

      // Assert
      expect([first, second]).toEqual([true, false]);
      expect((await orderRow())?.invoicingStartedAt).toBeInstanceOf(Date);
    });

    it('does not claim an order that is no longer PENDING', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      await sut.markReconciling(ORDER_ID, 'timeout');

      // Act
      const claimed = await sut.claimInvoicing(ORDER_ID);

      // Assert
      expect(claimed).toBe(false);
    });

    it('changes nothing when the order is no longer PENDING', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      await sut.markFailed(ORDER_ID, 'erp_rejected');

      // Act
      const invoiced = await sut.markInvoiced(ORDER_ID, 'nf-1');
      const reconciling = await sut.markReconciling(ORDER_ID, 'timeout');

      // Assert
      expect([invoiced, reconciling]).toEqual([false, false]);
      expect(await orderRow()).toMatchObject({
        status: 'FAILED',
        invoiceId: null,
        statusReason: 'erp_rejected',
      });
    });

    it('returns the stock once when markFailed runs twice', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const first = await sut.markFailed(ORDER_ID, 'erp_rejected');
      const second = await sut.markFailed(ORDER_ID, 'erp_rejected');

      // Assert
      expect([first, second]).toEqual([true, false]);
      expect(await availableOf('a')).toBe(10);
      expect(await availableOf('b')).toBe(1);
      expect(await orderRow()).toMatchObject({ status: 'FAILED', statusReason: 'erp_rejected' });
    });

    it('keeps the stock reserved when the order goes to RECONCILING', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const changed = await sut.markReconciling(ORDER_ID, 'timeout');

      // Assert
      expect(changed).toBe(true);
      expect(await orderRow()).toMatchObject({ status: 'RECONCILING', statusReason: 'timeout' });
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
    });

    it('marks a PENDING order INVOICED with the invoice id', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const changed = await sut.markInvoiced(ORDER_ID, 'nf-1');

      // Assert
      expect(changed).toBe(true);
      expect(await orderRow()).toMatchObject({ status: 'INVOICED', invoiceId: 'nf-1', statusReason: null });
      expect(await availableOf('a')).toBe(8);
    });
  });

  describe('payment', () => {
    const PAYMENT_ID = 'pay_1';

    const makeAuthorization = (
      overrides: Partial<PaymentAuthorizationRecord> = {},
    ): PaymentAuthorizationRecord => ({
      paymentId: PAYMENT_ID,
      event: {
        eventId: randomUUID(),
        type: ORDER_PAID,
        version: 1,
        occurredAt: '2026-12-06T12:00:00.000Z',
        orderId: ORDER_ID,
        totalCents: 18970,
        currency: 'BRL',
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
        ],
        paymentId: PAYMENT_ID,
      },
      correlationId: 'corr-1',
      ...overrides,
    });

    const paidEvents = () => database.db.select().from(outboxEvents).where(eq(outboxEvents.type, ORDER_PAID));

    it('records the authorization and the order.paid event once under concurrent deliveries', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());

      // Act
      const results = await Promise.all([
        sut.markPaymentAuthorized(ORDER_ID, makeAuthorization()),
        sut.markPaymentAuthorized(ORDER_ID, makeAuthorization()),
      ]);

      // Assert
      expect(results.toSorted()).toEqual([false, true]);
      expect(await paidEvents()).toHaveLength(1);
      expect((await sut.findById(ORDER_ID))?.paymentStatus).toBe('AUTHORIZED');
    });

    it('records the authorization of an order that already left PENDING', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      await sut.markFailed(ORDER_ID, 'manual');

      // Act
      const recorded = await sut.markPaymentAuthorized(ORDER_ID, makeAuthorization());

      // Assert
      expect(recorded).toBe(true);
      expect(await sut.findPaymentsToSettle(10)).toEqual([
        { orderId: ORDER_ID, paymentId: PAYMENT_ID, action: 'cancel' },
      ]);
    });

    it('leaves out of the settlement an order with no payment or no final status', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      await sut.placeOrder(
        makeNewOrder({
          orderId: OTHER_ORDER_ID,
          idempotencyKey: 'key-2',
          items: [{ productId: 'a', quantity: 1, unitPriceCents: 4990 }],
        }),
      );
      await sut.markPaymentAuthorized(ORDER_ID, makeAuthorization());
      await sut.markInvoiced(OTHER_ORDER_ID, 'inv-2');

      // Act
      const toSettle = await sut.findPaymentsToSettle(10);

      // Assert
      expect(toSettle).toEqual([]);
    });

    it('captures an authorized payment once and takes it out of the settlement', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      await sut.markPaymentAuthorized(ORDER_ID, makeAuthorization());
      await sut.markInvoiced(ORDER_ID, 'inv-1');
      const before = await sut.findPaymentsToSettle(10);

      // Act
      const first = await sut.markPaymentCaptured(ORDER_ID);
      const second = await sut.markPaymentCaptured(ORDER_ID);
      const cancelled = await sut.markPaymentCancelled(ORDER_ID);

      // Assert
      expect(before).toEqual([{ orderId: ORDER_ID, paymentId: PAYMENT_ID, action: 'capture' }]);
      expect([first, second, cancelled]).toEqual([true, false, false]);
      expect((await sut.findById(ORDER_ID))?.paymentStatus).toBe('CAPTURED');
      expect(await sut.findPaymentsToSettle(10)).toEqual([]);
    });

    it('writes the order.paid event with the correlation id in the same transaction', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.placeOrder(makeNewOrder());
      const authorization = makeAuthorization({ traceContext: { traceparent: '00-abc-def-01' } });

      // Act
      await sut.markPaymentAuthorized(ORDER_ID, authorization);

      // Assert
      const [event] = await paidEvents();
      expect(event).toMatchObject({
        id: authorization.event.eventId,
        aggregateId: ORDER_ID,
        correlationId: 'corr-1',
        traceContext: { traceparent: '00-abc-def-01' },
        publishedAt: null,
      });
      expect(OrderPaidEventSchema.parse(event?.payload)).toEqual(authorization.event);
    });
  });

  describe('edge cases', () => {
    it('reserves the exact remaining stock down to zero', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [{ productId: 'b', quantity: 1, unitPriceCents: 8990 }],
        totalCents: 8990,
      });

      // Act
      await sut.placeOrder(order);

      // Assert
      expect(await availableOf('b')).toBe(0);
    });

    it('reserves items in any request order (sorting is internal)', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
        ],
      });

      // Act
      await sut.placeOrder(order);

      // Assert
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
    });
  });

  describe('happy path', () => {
    it('decrements the stock and stores the order and its items with the frozen price', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const placed = await sut.placeOrder(makeNewOrder());

      // Assert
      expect(placed).toEqual({
        order: {
          orderId: ORDER_ID,
          status: 'PENDING',
          paymentStatus: null,
          totalCents: 18970,
          currency: 'BRL',
          createdAt: expect.any(String),
        },
        replayed: false,
        eventId: expect.any(String),
      });
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
      expect(await database.db.select().from(orders)).toEqual([
        expect.objectContaining({
          id: ORDER_ID,
          status: 'PENDING',
          totalCents: 18970,
          currency: 'BRL',
          idempotencyKey: 'key-1',
          requestHash: 'hash-1',
        }),
      ]);
      expect(await database.db.select().from(orderItems)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ orderId: ORDER_ID, productId: 'a', quantity: 2, unitPriceCents: 4990 }),
          expect.objectContaining({ orderId: ORDER_ID, productId: 'b', quantity: 1, unitPriceCents: 8990 }),
        ]),
      );
    });

    it('writes a pending order.placed event with the order in the same transaction', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const placed = await sut.placeOrder(makeNewOrder());

      // Assert
      if (placed.replayed) throw new Error('esperava um pedido novo');
      const [event, ...others] = await database.db.select().from(outboxEvents);
      expect(others).toHaveLength(0);
      expect(event).toMatchObject({
        id: placed.eventId,
        type: 'order.placed',
        aggregateId: ORDER_ID,
        correlationId: 'corr-1',
        publishedAt: null,
      });
      expect(OrderPlacedEventSchema.parse(event?.payload)).toEqual({
        eventId: placed.eventId,
        type: 'order.placed',
        version: 1,
        occurredAt: placed.order.createdAt,
        orderId: ORDER_ID,
        totalCents: 18970,
        currency: 'BRL',
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
        ],
      });
    });
  });
});
