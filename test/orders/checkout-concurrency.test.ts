import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database, migrateDatabase } from '../../src/infra/database/client.js';
import { outboxEvents } from '../../src/infra/database/schema.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { createLogger } from '../../src/infra/telemetry/logger.js';
import { productStock, seedStock } from '../../src/modules/inventory/index.js';
import { orderItems, orders } from '../../src/modules/orders/index.js';
import { createTestApp } from '../helpers/app.js';
import type { TestClient } from '../helpers/client.js';
import { seedProduct } from '../helpers/erp.js';

const A = seedProduct(0);
const B = seedProduct(1);

/**
 * PGlite serves one connection at a time, so there the test proves the rule. Real concurrency is proven
 * on PostgreSQL (`TEST_DATABASE_URL`), with a pool larger than the number of simultaneous requests.
 */
const backends = [
  { name: 'PGlite', url: undefined },
  ...(process.env.TEST_DATABASE_URL ? [{ name: 'PostgreSQL', url: process.env.TEST_DATABASE_URL }] : []),
];

describe.each(backends)('POST /checkout under concurrency ($name)', ({ url }) => {
  let database: Database;

  beforeEach(async () => {
    const logger = createLogger({ level: 'silent', service: 'test' });
    database = await createDatabase({ logger, url, poolMax: 60, connectionTimeoutMs: 10_000 });
    await migrateDatabase(database, logger);
    // The test PostgreSQL is shared across runs: each test starts from empty tables.
    await database.db.delete(outboxEvents);
    await database.db.delete(orderItems);
    await database.db.delete(orders);
    await database.db.delete(productStock);
  });
  afterEach(() => database.close());

  const makeSut = () => createTestApp({ database, erp: new FakeErpService() });

  /** A fresh Idempotency-Key per call (separate purchases) unless the test fixes one (retries). */
  const checkout = (client: TestClient, products: (typeof A)[], idempotencyKey: string = randomUUID()) =>
    client.post<{ data: { orderId: string } }>(
      '/checkout',
      {
        items: products.map((product) => ({
          productId: product.id,
          quantity: 1,
          expectedUnitPriceCents: product.priceCents,
        })),
      },
      { headers: { 'idempotency-key': idempotencyKey } },
    );

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: productStock.available })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  const eventOrderIds = async () =>
    (await database.db.select({ aggregateId: outboxEvents.aggregateId }).from(outboxEvents))
      .map((row) => row.aggregateId)
      .sort();

  it('never sells beyond the stock: 50 simultaneous checkouts for 5 units', async () => {
    // Arrange
    await seedStock(database, [{ productId: A.id, available: 5 }]);
    const { client } = makeSut();

    // Act
    const responses = await Promise.all(Array.from({ length: 50 }, () => checkout(client, [A])));

    // Assert
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 202)).toHaveLength(5);
    expect(statuses.filter((status) => status === 409)).toHaveLength(45);
    expect(await availableOf(A.id)).toBe(0);
    const orderIds = (await database.db.select({ id: orders.id }).from(orders)).map((row) => row.id).sort();
    expect(orderIds).toHaveLength(5);
    // Exactly one event per order: none for the 45 rejected checkouts.
    expect(await eventOrderIds()).toEqual(orderIds);
  });

  it('handles (A, B) and (B, A) at the same time without deadlock or negative stock', async () => {
    // Arrange
    await seedStock(database, [
      { productId: A.id, available: 1 },
      { productId: B.id, available: 1 },
    ]);
    const { client } = makeSut();

    // Act
    const responses = await Promise.all([checkout(client, [A, B]), checkout(client, [B, A])]);

    // Assert
    expect(responses.map((res) => res.status).sort()).toEqual([202, 409]);
    expect(await availableOf(A.id)).toBe(0);
    expect(await availableOf(B.id)).toBe(0);
    expect(await database.db.select().from(orders)).toHaveLength(1);
  });

  it('creates one order for 20 simultaneous retries with the same Idempotency-Key', async () => {
    // Arrange
    await seedStock(database, [{ productId: A.id, available: 5 }]);
    const { client } = makeSut();

    // Act
    const responses = await Promise.all(Array.from({ length: 20 }, () => checkout(client, [A], 'retry-key')));

    // Assert
    expect(responses.map((res) => res.status)).toEqual(Array(20).fill(202));
    expect(new Set(responses.map((res) => res.body.data.orderId)).size).toBe(1);
    expect(await availableOf(A.id)).toBe(4);
    expect(await database.db.select().from(orders)).toHaveLength(1);
    expect(await eventOrderIds()).toEqual([responses[0]?.body.data.orderId]);
  });
});
