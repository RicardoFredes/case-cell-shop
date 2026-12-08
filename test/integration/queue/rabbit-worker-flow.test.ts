import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { orderEventsHandler } from '@test/helpers/order-events.js';
import { Connection } from 'rabbitmq-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { RabbitQueue, rabbitTopology } from '@/infra/queue/index.js';

const RABBITMQ_URL = process.env.TEST_RABBITMQ_URL;
const PRODUCT = seedProduct(2);

/**
 * API and worker as two RabbitQueue instances in one process: the API side only publishes (relay), the
 * worker side only consumes. Same database, as with PostgreSQL shared between the two processes.
 */
describe.runIf(RABBITMQ_URL)('checkout → outbox → RabbitMQ → worker', () => {
  const url = RABBITMQ_URL ?? '';
  let database: Database;
  let prefix: string;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: 5 }]);
    prefix = `test-${randomUUID()}`;
  });

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
    const admin = new Connection(url);
    const names = rabbitTopology(prefix);
    const queues = [names.queue, names.parkingQueue, ...[1, 2, 3, 4].map(names.retryQueue)];
    await Promise.all(queues.map((queue) => admin.queueDelete({ queue })));
    await admin.exchangeDelete({ exchange: names.exchange });
    await admin.exchangeDelete({ exchange: names.deadLetterExchange });
    await admin.close();
    await database.close();
  });

  const makeQueue = () => {
    const { logger } = createTestLogger();
    const queue = new RabbitQueue({
      url,
      logger,
      retry: { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 50 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
      prefetch: 5,
      connectTimeoutMs: 2_000,
      publishTimeoutMs: 2_000,
      deliveryLimit: 10,
      topologyPrefix: prefix,
    });
    closers.push(() => queue.close());
    return queue;
  };

  const makeSut = () => {
    const apiQueue = makeQueue();
    const workerQueue = makeQueue();
    const api = createTestApp({ database, queue: apiQueue });
    const worker = createTestApp({ database, queue: workerQueue });
    workerQueue.consume(orderEventsHandler(worker.useCases, worker.deps.logger));
    const relay = new OutboxRelay({
      db: database.db,
      queue: apiQueue,
      logger: api.deps.logger,
      batchSize: 10,
      pollIntervalMs: 10,
      publishTimeoutMs: 2_000,
    });
    return { api, relay };
  };

  it('invoices the order placed through the API in the worker process', async () => {
    // Arrange
    const { api, relay } = makeSut();
    const checkout = await api.client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );

    // Act
    const published = await relay.runOnce();

    // Assert
    expect(published).toBe(1);
    await vi.waitFor(
      async () => {
        // Publishes the `order.paid` that the payment handler writes after the first delivery.
        await relay.runOnce();
        const status = await api.client.get<{ data: { status: string } }>(
          `/orders/${checkout.body.data.orderId}/status`,
        );
        expect(status.body.data.status).toBe('INVOICED');
      },
      { timeout: 5_000, interval: 20 },
    );
  });
});
