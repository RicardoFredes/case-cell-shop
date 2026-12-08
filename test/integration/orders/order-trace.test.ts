import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { orderEventsHandler, relayOrderEvents } from '@test/helpers/order-events.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { FakeErpService, ObservedErpService } from '@/infra/erp/index.js';
import { MemoryQueue } from '@/infra/queue/index.js';

const PRODUCT = seedProduct(2);
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

describe('order trace: checkout → outbox → queue → worker → ERP', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: 5 }]);
  });
  afterEach(() => database.close());

  /** Every piece shares one telemetry, as in the process: the spans land in the same in-memory exporter. */
  const makeSut = () => {
    const { telemetry, spans } = createTestTelemetry();
    const { meter, tracer } = telemetry;
    const erp = new ObservedErpService({ inner: new FakeErpService(), meter, tracer });
    const { client, useCases, deps, lines } = createTestApp({ database, erp, telemetry, meter, tracer });
    const queue = new MemoryQueue({
      logger: deps.logger,
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
      meter,
      tracer,
    });
    queue.consume(orderEventsHandler(useCases, deps.logger));
    const relay = new OutboxRelay({
      db: database.db,
      queue,
      logger: deps.logger,
      batchSize: 10,
      pollIntervalMs: 10,
      publishTimeoutMs: 1_000,
      tracer,
    });
    return { client, queue, relay, spans, lines };
  };

  it('puts the worker spans and logs in the trace of the checkout request', async () => {
    // Arrange
    const { client, queue, relay, spans, lines } = makeSut();

    // Act
    await client.post(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID(), traceparent: TRACEPARENT } },
    );
    await relayOrderEvents(relay);
    await queue.close();

    // Assert
    const traceOf = (name: string) =>
      spans
        .getFinishedSpans()
        .filter((span) => span.name === name)
        .map((span) => span.spanContext().traceId);
    for (const name of [
      'checkout.place_order',
      'queue.process order.placed',
      'orders.authorize_payment',
      'queue.process order.paid',
      'orders.invoice',
      'erp.createInvoice',
    ]) {
      expect(traceOf(name), name).toEqual([TRACE_ID]);
    }
    expect(lines).toContainEqual(expect.objectContaining({ event: 'order.invoiced', traceId: TRACE_ID }));
  });
});
