import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { orderEventsHandler, relayOrderEvents } from '@test/helpers/order-events.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { deadLetterMessages, outboxEvents } from '@/infra/database/schema.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { FakePaymentGateway } from '@/infra/payment/index.js';
import { MemoryQueue } from '@/infra/queue/index.js';
import {
  AuthorizePaymentUseCase,
  DrizzleOrderRepository,
  HandleOrderPaidUseCase,
  orders,
} from '@/modules/orders/index.js';

const PRODUCT = seedProduct(2);

describe('queue retry and DLQ: outbox → relay → queue → worker', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: 5 }]);
  });
  afterEach(() => database.close());

  /** The real pipeline with a short retry policy; the test may swap the order repository. */
  const makeSut = (repository: DrizzleOrderRepository = new DrizzleOrderRepository(database.db)) => {
    const { logger, lines } = createTestLogger();
    const erp = new FakeErpService();
    const handleOrderPaid = new HandleOrderPaidUseCase({
      orders: repository,
      erp,
      erpTimeoutMs: 1_000,
      logger,
    });
    const authorizePayment = new AuthorizePaymentUseCase({
      orders: repository,
      payments: new FakePaymentGateway(),
      paymentTimeoutMs: 1_000,
      logger,
    });
    const queue = new MemoryQueue({
      logger,
      retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 5 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
    });
    queue.consume(orderEventsHandler({ authorizePayment, handleOrderPaid }, logger));
    const relay = new OutboxRelay({
      db: database.db,
      queue,
      logger,
      batchSize: 10,
      pollIntervalMs: 10,
      publishTimeoutMs: 1_000,
    });
    return { queue, relay, erp, lines };
  };

  const placeOrder = async () => {
    const orderId = randomUUID();
    await new DrizzleOrderRepository(database.db).placeOrder({
      orderId,
      idempotencyKey: randomUUID(),
      requestHash: 'hash',
      totalCents: PRODUCT.priceCents,
      currency: 'BRL',
      items: [{ productId: PRODUCT.id, quantity: 1, unitPriceCents: PRODUCT.priceCents }],
      correlationId: 'corr-1',
    });
    return orderId;
  };

  const statusOf = async (orderId: string) => {
    const [row] = await database.db
      .select({ status: orders.status })
      .from(orders)
      .where(eq(orders.id, orderId));
    return row?.status;
  };

  it('stores an event with an invalid payload in the DLQ, without retry', async () => {
    // Arrange
    const { queue, relay, lines } = makeSut();
    const eventId = randomUUID();
    await database.db.insert(outboxEvents).values({
      id: eventId,
      type: 'order.placed',
      aggregateId: 'qualquer',
      payload: { eventId, type: 'order.placed', version: 99 },
      correlationId: 'corr-invalid',
    });

    // Act
    await relay.runOnce();
    await queue.close();

    // Assert
    const rows = await database.db.select().from(deadLetterMessages);
    expect(rows).toEqual([
      expect.objectContaining({
        messageId: eventId,
        correlationId: 'corr-invalid',
        attempts: 1,
        reason: 'non_retryable',
      }),
    ]);
    expect(lines).toContainEqual(
      expect.objectContaining({ event: 'queue.dead_lettered', correlationId: 'corr-invalid' }),
    );
  });

  it('invoices the order when the first two deliveries fail reading it, calling the ERP once', async () => {
    // Arrange
    const repository = new DrizzleOrderRepository(database.db);
    const findById = repository.findById.bind(repository);
    let reads = 0;
    vi.spyOn(repository, 'findById').mockImplementation(async (orderId) => {
      reads += 1;
      if (reads <= 2) throw new Error('banco fora');
      return findById(orderId);
    });
    const { queue, relay, erp } = makeSut(repository);
    const orderId = await placeOrder();

    // Act
    await relayOrderEvents(relay);
    await vi.waitFor(async () => expect(await statusOf(orderId)).toBe('INVOICED'), { timeout: 2_000 });
    await queue.close();

    // Assert
    // Three reads until the payment is authorized, one more to invoice.
    expect(reads).toBe(4);
    expect(erp.issuedInvoices()).toHaveLength(1);
    expect(await database.db.select().from(deadLetterMessages)).toEqual([]);
  });
});
