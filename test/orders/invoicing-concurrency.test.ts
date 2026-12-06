import { randomUUID } from 'node:crypto';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { createLogger } from '@/infra/telemetry/logger.js';
import { productStock, seedStock } from '@/modules/inventory/index.js';
import {
  DrizzleOrderRepository,
  HandleOrderPlacedUseCase,
  orderItems,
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
    const logger = createLogger({ level: 'silent', service: 'test' });
    database = await createDatabase({ logger, url, poolMax: 20, connectionTimeoutMs: 10_000 });
    await migrateDatabase(database, logger);
    // The test PostgreSQL is shared across runs: each test starts from empty tables.
    await database.db.delete(outboxEvents);
    await database.db.delete(orderItems);
    await database.db.delete(orders);
    await database.db.delete(productStock);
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

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: productStock.available })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  it('returns the stock once for two simultaneous markFailed calls', async () => {
    // Arrange
    await seedStock(database, [
      { productId: 'a', available: 5 },
      { productId: 'b', available: 5 },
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
    expect(await availableOf('a')).toBe(5);
    expect(await availableOf('b')).toBe(5);
  });

  it('lets only one of five simultaneous claims through', async () => {
    // Arrange
    await seedStock(database, [
      { productId: 'a', available: 5 },
      { productId: 'b', available: 5 },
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
    await seedStock(database, [{ productId: PRODUCT.id, available: 5 }]);
    const repository = new DrizzleOrderRepository(database.db);
    const erp = new FakeErpService();
    const { logger, lines } = createTestLogger();
    const consumer = new HandleOrderPlacedUseCase({ orders: repository, erp, erpTimeoutMs: 5_000, logger });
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
    const [event] = await database.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, orderId));
    if (!event) throw new Error('esperava o evento do pedido no outbox');
    const message = {
      id: event.id,
      type: event.type,
      payload: event.payload,
      correlationId: event.correlationId,
    };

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
