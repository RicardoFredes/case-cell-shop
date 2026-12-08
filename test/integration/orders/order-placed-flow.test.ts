import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { orderEventsHandler, relayOrderEvents } from '@test/helpers/order-events.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { ErpInvoiceRejectedError, FakeErpService } from '@/infra/erp/index.js';
import { MemoryQueue } from '@/infra/queue/index.js';
import { productStock, sellableStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(2);
const INITIAL_STOCK = 5;

describe('order.placed flow: checkout → outbox → relay → queue → worker', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: INITIAL_STOCK }]);
  });
  afterEach(() => database.close());

  /** Checkout, the relay cycles of both order events and the worker draining the queue; then the status the client would poll. */
  const placeAndProcess = async (erp: FakeErpService) => {
    const { client, lines, useCases, deps } = createTestApp({ database, erp });
    const queue = new MemoryQueue({
      logger: deps.logger,
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
    });
    queue.consume(orderEventsHandler(useCases, deps.logger));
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
      { items: [{ productId: PRODUCT.id, quantity: 2, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    expect(checkout.status).toBe(202);
    await relayOrderEvents(relay);
    await queue.close();
    const status = await client.get<{ data: { status: string } }>(
      `/orders/${checkout.body.data.orderId}/status`,
    );
    return { checkout, status, lines };
  };

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  it('fails the order and returns the stock when the ERP rejects the invoice', async () => {
    // Arrange
    const erp = new FakeErpService();
    vi.spyOn(erp, 'createInvoice').mockRejectedValue(new ErpInvoiceRejectedError('pedido inválido'));

    // Act
    const { status } = await placeAndProcess(erp);

    // Assert
    expect(status.body.data.status).toBe('FAILED');
    expect(status.headers.get('retry-after')).toBeNull();
    expect(await availableOf(PRODUCT.id)).toBe(INITIAL_STOCK);
  });

  it('leaves the order RECONCILING with the stock reserved when the ERP fails', async () => {
    // Arrange
    const erp = new FakeErpService();
    vi.spyOn(erp, 'createInvoice').mockRejectedValue(new Error('ERP fora do ar'));

    // Act
    const { status } = await placeAndProcess(erp);

    // Assert
    expect(status.body.data.status).toBe('RECONCILING');
    expect(status.headers.get('retry-after')).not.toBeNull();
    expect(await availableOf(PRODUCT.id)).toBe(INITIAL_STOCK - 2);
  });

  it('invoices the order with the correlation id of the checkout response', async () => {
    // Arrange
    const erp = new FakeErpService();

    // Act
    const { checkout, status, lines } = await placeAndProcess(erp);

    // Assert
    const orderId = checkout.body.data.orderId;
    expect(status.body.data.status).toBe('INVOICED');
    expect(status.headers.get('retry-after')).toBeNull();
    expect(erp.issuedInvoices().map((invoice) => invoice.request.orderId)).toEqual([orderId]);
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'order.invoiced',
        orderId,
        correlationId: checkout.headers.get('x-correlation-id'),
      }),
    );
  });
});
