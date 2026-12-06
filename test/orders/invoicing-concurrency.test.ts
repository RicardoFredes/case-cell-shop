import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { createLogger } from '@/infra/telemetry/logger.js';
import { productStock, seedStock } from '@/modules/inventory/index.js';
import { DrizzleOrderRepository, orderItems, orders } from '@/modules/orders/index.js';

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
});
