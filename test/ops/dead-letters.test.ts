import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { deadLetterMessages } from '@/infra/database/dead-letter.schema.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { MemoryQueue, type Queue } from '@/infra/queue/index.js';
import { seedStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(2);
const PATH = '/devtools/ops/dead-letters';

type StatusBody = { data: { status: string } };

describe('DLQ operations routes', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [{ productId: PRODUCT.id, available: 10 }]);
  });
  afterEach(() => database.close());

  /** The queue is a MemoryQueue wired to the order consumer, like the worker; `queue` overrides it. */
  const makeSut = ({
    queue,
    devtools = true,
  }: {
    queue?: Pick<Queue, 'publish'>;
    devtools?: boolean;
  } = {}) => {
    const { logger, lines } = createTestLogger();
    const memoryQueue = new MemoryQueue({
      logger,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      deadLetters: new DrizzleDeadLetterStore(database.db),
    });
    const app = createTestApp({ database, devtools, logger, queue: queue ?? memoryQueue });
    memoryQueue.consume((message) => app.useCases.handleOrderPlaced.execute(message));
    return { ...app, lines, memoryQueue };
  };

  /** A `PENDING` order whose `order.placed` message gave up and sits in the DLQ; returns both ids. */
  const deadLetterAnOrder = async ({ client }: ReturnType<typeof makeSut>) => {
    const checkout = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    const { orderId } = checkout.body.data;
    const [event] = await database.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, orderId));
    if (!event) throw new Error('esperava o evento do pedido no outbox');
    await new DrizzleDeadLetterStore(database.db).save({
      message: { id: event.id, type: event.type, payload: event.payload, correlationId: event.correlationId },
      attempts: 5,
      reason: 'max_attempts',
      lastError: 'banco fora',
    });
    const [row] = await database.db
      .select({ id: deadLetterMessages.id })
      .from(deadLetterMessages)
      .where(eq(deadLetterMessages.messageId, event.id));
    return { orderId, deadLetterId: row?.id ?? '' };
  };

  const rowOf = async (id: string) => {
    const [row] = await database.db.select().from(deadLetterMessages).where(eq(deadLetterMessages.id, id));
    return row;
  };

  describe('invalid input', () => {
    it.each([
      { case: 'a batch limit of 0', path: `${PATH}/reprocess`, body: { limit: 0 } },
      { case: 'a batch limit above 100', path: `${PATH}/reprocess`, body: { limit: 101 } },
      { case: 'a discard without note', path: `${PATH}/${randomUUID()}/discard`, body: { note: ' ' } },
    ])('returns 422 for $case', async ({ path, body }) => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.post(path, body);

      // Assert
      expect(res.status).toBe(422);
    });
  });

  describe('business rules', () => {
    it('does not exist without devtools (production)', async () => {
      // Arrange
      const { client } = makeSut({ devtools: false });

      // Act
      const res = await client.get(PATH);

      // Assert
      expect(res.status).toBe(404);
    });

    it('returns 409 DEAD_LETTER_ALREADY_RESOLVED when reprocessing twice', async () => {
      // Arrange
      const sut = makeSut();
      const { deadLetterId } = await deadLetterAnOrder(sut);
      await sut.client.post(`${PATH}/${deadLetterId}/reprocess`, {});

      // Act
      const res = await sut.client.post(`${PATH}/${deadLetterId}/reprocess`, {});

      // Assert
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'DEAD_LETTER_ALREADY_RESOLVED' });
    });
  });

  describe('dependency failures', () => {
    it('returns 503 QUEUE_UNAVAILABLE and keeps the message pending when publishing fails', async () => {
      // Arrange
      const sut = makeSut({
        queue: {
          publish: async () => {
            throw new Error('fila fora');
          },
        },
      });
      const { deadLetterId } = await deadLetterAnOrder(sut);

      // Act
      const res = await sut.client.post(`${PATH}/${deadLetterId}/reprocess`, {});

      // Assert
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code: 'QUEUE_UNAVAILABLE' });
      expect(await rowOf(deadLetterId)).toMatchObject({ resolvedAt: null, resolution: null });
    });
  });

  describe('happy path', () => {
    it('reprocesses the message of a PENDING order, which the worker then invoices', async () => {
      // Arrange
      const sut = makeSut();
      const { orderId, deadLetterId } = await deadLetterAnOrder(sut);

      // Act
      const res = await sut.client.post(`${PATH}/${deadLetterId}/reprocess`, {});
      await sut.memoryQueue.close();

      // Assert
      expect(res.status).toBe(200);
      const status = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('INVOICED');
      expect(await rowOf(deadLetterId)).toMatchObject({ resolution: 'reprocessed' });
      expect(sut.lines).toContainEqual(
        expect.objectContaining({
          event: 'ops.action',
          action: 'dead_letter.reprocess',
          targetId: deadLetterId,
        }),
      );
    });

    it('reprocesses the pending messages in a batch and lists them as resolved', async () => {
      // Arrange
      const sut = makeSut();
      await deadLetterAnOrder(sut);
      await deadLetterAnOrder(sut);

      // Act
      const res = await sut.client.post<{ data: { reprocessed: number; failed: number } }>(
        `${PATH}/reprocess`,
        {
          type: 'order.placed',
          limit: 10,
        },
      );
      await sut.memoryQueue.close();

      // Assert
      expect(res.body.data).toEqual({ reprocessed: 2, failed: 0 });
      const pending = await sut.client.get<{ data: { items: unknown[] } }>(PATH);
      const resolved = await sut.client.get<{ data: { items: unknown[] } }>(`${PATH}?status=resolved`);
      expect(pending.body.data.items).toHaveLength(0);
      expect(resolved.body.data.items).toHaveLength(2);
    });

    it('discards a message with a note, keeping the row', async () => {
      // Arrange
      const sut = makeSut();
      const { deadLetterId } = await deadLetterAnOrder(sut);

      // Act
      const res = await sut.client.post(`${PATH}/${deadLetterId}/discard`, { note: 'payload de teste' });

      // Assert
      expect(res.status).toBe(200);
      expect(await rowOf(deadLetterId)).toMatchObject({ resolution: 'discarded' });
      expect(sut.lines).toContainEqual(
        expect.objectContaining({
          event: 'ops.action',
          action: 'dead_letter.discard',
          note: 'payload de teste',
        }),
      );
    });
  });
});
