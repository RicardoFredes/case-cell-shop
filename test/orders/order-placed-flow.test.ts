import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { MemoryQueue } from '@/infra/queue/index.js';
import { seedStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(2);

describe('order.placed flow: checkout → outbox → relay → queue → worker', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [{ productId: PRODUCT.id, available: 5 }]);
  });
  afterEach(() => database.close());

  it('delivers the order to the worker with the correlation id of the checkout response', async () => {
    // Arrange
    const { client, lines, useCases, deps } = createTestApp({ database });
    const queue = new MemoryQueue(deps.logger);
    queue.consume((message) => useCases.handleOrderPlaced.execute(message));
    const relay = new OutboxRelay({
      db: database.db,
      queue,
      logger: deps.logger,
      batchSize: 10,
      pollIntervalMs: 10,
      publishTimeoutMs: 1_000,
    });
    const checkout = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );

    // Act
    await relay.runOnce();
    await queue.close();

    // Assert
    expect(checkout.status).toBe(202);
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'order_event.received',
        orderId: checkout.body.data.orderId,
        correlationId: checkout.headers.get('x-correlation-id'),
      }),
    );
  });
});
