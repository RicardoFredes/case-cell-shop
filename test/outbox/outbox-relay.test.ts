import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@test/helpers/database.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { asc, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { outboxEvents } from '@/infra/database/schema.js';
import type { Queue, QueueMessage } from '@/infra/queue/index.js';

const BATCH_SIZE = 3;

/** Queue double that records what was published; `failOn` makes the publish of that event id fail. */
const makeRecordingQueue = ({ failOn }: { failOn?: string } = {}) => {
  const published: QueueMessage[] = [];
  const queue: Pick<Queue, 'publish'> = {
    publish: async (message) => {
      if (message.id === failOn) throw new Error('fila fora');
      published.push(message);
    },
  };
  return { queue, published };
};

describe('OutboxRelay', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  /** Pending events with increasing created_at, so their publish order is known. */
  const seedEvents = async (count: number) => {
    const ids = Array.from({ length: count }, () => randomUUID());
    await database.db.insert(outboxEvents).values(
      ids.map((id, index) => ({
        id,
        type: 'order.placed',
        aggregateId: `order-${index}`,
        payload: { eventId: id, index },
        correlationId: `corr-${index}`,
        createdAt: new Date(Date.UTC(2026, 11, 6, 12, 0, index)),
      })),
    );
    return ids;
  };

  const pendingIds = async () =>
    (
      await database.db
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(isNull(outboxEvents.publishedAt))
        .orderBy(asc(outboxEvents.createdAt))
    ).map((row) => row.id);

  const makeSut = (queue: Pick<Queue, 'publish'>) => {
    const { logger, lines } = createTestLogger();
    const sut = new OutboxRelay({
      db: database.db,
      queue,
      logger,
      batchSize: BATCH_SIZE,
      pollIntervalMs: 10,
      publishTimeoutMs: 100,
    });
    return { sut, lines };
  };

  describe('dependency failures', () => {
    it('marks nothing when the queue fails, leaving the batch pending for the next cycle', async () => {
      // Arrange
      const ids = await seedEvents(2);
      const { queue } = makeRecordingQueue({ failOn: ids[1] });
      const { sut, lines } = makeSut(queue);

      // Act
      const published = await sut.runOnce();

      // Assert
      expect(published).toBe(0);
      expect(await pendingIds()).toEqual(ids);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'outbox.publish_failed' }),
      );
    });

    it('gives up on a publish that exceeds the deadline and keeps the event pending', async () => {
      // Arrange
      const ids = await seedEvents(1);
      const { sut } = makeSut({ publish: () => new Promise(() => {}) });

      // Act
      const published = await sut.runOnce();

      // Assert
      expect(published).toBe(0);
      expect(await pendingIds()).toEqual(ids);
    });
  });

  describe('edge cases', () => {
    it('never publishes an event that was already published', async () => {
      // Arrange
      await seedEvents(2);
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);
      await sut.runOnce();

      // Act
      const second = await sut.runOnce();

      // Assert
      expect(second).toBe(0);
      expect(published).toHaveLength(2);
    });

    it('publishes one batch per cycle in created_at order, and the rest on the next cycle', async () => {
      // Arrange
      const ids = await seedEvents(BATCH_SIZE + 2);
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);

      // Act
      const first = await sut.runOnce();
      const afterFirst = published.map((message) => message.id);
      const second = await sut.runOnce();

      // Assert
      expect(first).toBe(BATCH_SIZE);
      expect(afterFirst).toEqual(ids.slice(0, BATCH_SIZE));
      expect(second).toBe(2);
      expect(published.map((message) => message.id)).toEqual(ids);
    });

    it('stop waits for the cycle in progress and the loop publishes nothing after it', async () => {
      // Arrange
      await seedEvents(1);
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);
      sut.start();

      // Act
      await sut.stop();
      await seedEvents(1);
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Assert
      expect(published).toHaveLength(1);
      expect(await pendingIds()).toHaveLength(1);
    });
  });

  describe('happy path', () => {
    it('publishes a pending event with its id, type, payload and correlation id, and marks it published', async () => {
      // Arrange
      const [id] = await seedEvents(1);
      const { queue, published } = makeRecordingQueue();
      const { sut, lines } = makeSut(queue);

      // Act
      const count = await sut.runOnce();

      // Assert
      expect(count).toBe(1);
      expect(published).toEqual([
        { id, type: 'order.placed', payload: { eventId: id, index: 0 }, correlationId: 'corr-0' },
      ]);
      expect(await pendingIds()).toEqual([]);
      expect(lines).toContainEqual(expect.objectContaining({ event: 'outbox.published', count: 1 }));
    });
  });
});
