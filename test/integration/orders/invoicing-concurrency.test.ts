import { randomUUID } from 'node:crypto';
import { createPostgresTestDatabase, createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { authorizeOrderPayment } from '@test/helpers/order-events.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { FakePaymentGateway } from '@/infra/payment/index.js';
import { productStock, seedStock } from '@/modules/inventory/index.js';
import {
  AuthorizePaymentUseCase,
  DrizzleOrderRepository,
  HandleOrderPaidUseCase,
  orders,
} from '@/modules/orders/index.js';

const PRODUCT = seedProduct(3);

/**
 * PGlite serves one connection at a time, so there the test proves the rule. Real concurrency is proven
 * on PostgreSQL (`TEST_DATABASE_URL`).
 */
const backends = [
  { name: 'PGlite', url: undefined },
  ...(process.env.TEST_DATABASE_URL ? [{ name: 'PostgreSQL', url: process.env.TEST_DATABASE_URL }] : []),
];

describe.each(backends)('order invoicing under concurrency ($name)', ({ url }) => {
  let database: Database;

  beforeEach(async () => {
    // A fresh database per test on PostgreSQL: other test files run in parallel on the same server.
    database = url ? await createPostgresTestDatabase(url, { poolMax: 20 }) : await createTestDatabase();
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleOrderRepository(database.db) });

  const placeOrder = async (sut: DrizzleOrderRepository) => {
    const orderId = randomUUID();
    await sut.placeOrder({
      orderId,
      idempotencyKey: randomUUID(),
      requestHash: 'hash',
      totalCents: 3000,
      currency: 'BRL',
      items: [
        { productId: 'a', quantity: 2, unitPriceCents: 1000 },
        { productId: 'b', quantity: 1, unitPriceCents: 1000 },
      ],
      correlationId: 'corr',
    });
    return orderId;
  };

  const stockRow = async (productId: string) => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, reserved: productStock.reserved })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row;
  };

  it('lowers on_hand and releases the reservation once for two simultaneous markInvoiced calls', async () => {
    // Arrange
    await seedStock(database, [
      { productId: 'a', onHand: 5 },
      { productId: 'b', onHand: 5 },
    ]);
    const { sut } = makeSut();
    const orderId = await placeOrder(sut);

    // Act
    const results = await Promise.all([sut.markInvoiced(orderId, 'nf-1'), sut.markInvoiced(orderId, 'nf-1')]);

    // Assert
    expect(results.sort()).toEqual([false, true]);
    expect(await stockRow('a')).toEqual({ onHand: 3, reserved: 0 });
    expect(await stockRow('b')).toEqual({ onHand: 4, reserved: 0 });
  });

  it('returns the stock once for two simultaneous markFailed calls', async () => {
    // Arrange
    await seedStock(database, [
      { productId: 'a', onHand: 5 },
      { productId: 'b', onHand: 5 },
    ]);
    const { sut } = makeSut();
    const orderId = await placeOrder(sut);

    // Act
    const results = await Promise.all([
      sut.markFailed(orderId, 'erp_rejected'),
      sut.markFailed(orderId, 'erp_rejected'),
    ]);

    // Assert
    expect(results.sort()).toEqual([false, true]);
    expect(await stockRow('a')).toEqual({ onHand: 5, reserved: 0 });
    expect(await stockRow('b')).toEqual({ onHand: 5, reserved: 0 });
  });

  it('lets only one of five simultaneous claims through', async () => {
    // Arrange
    await seedStock(database, [
      { productId: 'a', onHand: 5 },
      { productId: 'b', onHand: 5 },
    ]);
    const { sut } = makeSut();
    const orderId = await placeOrder(sut);

    // Act
    const results = await Promise.all(Array.from({ length: 5 }, () => sut.claimInvoicing(orderId)));

    // Assert
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('calls the ERP once when five deliveries of the same event run at the same time', async () => {
    // Arrange
    await seedStock(database, [{ productId: PRODUCT.id, onHand: 5 }]);
    const repository = new DrizzleOrderRepository(database.db);
    const erp = new FakeErpService();
    const { logger, lines } = createTestLogger();
    const consumer = new HandleOrderPaidUseCase({ orders: repository, erp, erpTimeoutMs: 5_000, logger });
    const authorizePayment = new AuthorizePaymentUseCase({
      orders: repository,
      payments: new FakePaymentGateway(),
      paymentTimeoutMs: 5_000,
      logger,
    });
    const orderId = randomUUID();
    await repository.placeOrder({
      orderId,
      idempotencyKey: randomUUID(),
      requestHash: 'hash',
      totalCents: PRODUCT.priceCents,
      currency: 'BRL',
      items: [{ productId: PRODUCT.id, quantity: 1, unitPriceCents: PRODUCT.priceCents }],
      correlationId: 'corr',
    });
    const message = await authorizeOrderPayment(database.db, { authorizePayment }, orderId);

    // Act
    await Promise.all(Array.from({ length: 5 }, () => consumer.execute(message)));

    // Assert
    expect(erp.issuedInvoices()).toHaveLength(1);
    const [order] = await database.db
      .select({ status: orders.status })
      .from(orders)
      .where(eq(orders.id, orderId));
    expect(order?.status).toBe('INVOICED');
    expect(lines.filter((line) => line.event === 'order.invoiced')).toHaveLength(1);
  });
});
