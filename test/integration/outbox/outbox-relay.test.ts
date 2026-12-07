import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@test/helpers/database.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { asc, inArray, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { outboxEvents } from '@/infra/database/schema.js';
import type { Queue, QueueMessage } from '@/infra/queue/index.js';

const BATCH_SIZE = 3;
const PUBLISH_TIMEOUT_MS = 100;
/** The relay's lease: one publish deadline per event of the batch, plus one. */
const CLAIM_LEASE_MS = (BATCH_SIZE + 1) * PUBLISH_TIMEOUT_MS;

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

  const claimAt = (ids: string[], claimedAt: Date) =>
    database.db.update(outboxEvents).set({ claimedAt }).where(inArray(outboxEvents.id, ids));

  const makeSut = (queue: Pick<Queue, 'publish'>) => {
    const { logger, lines } = createTestLogger();
    const sut = new OutboxRelay({
      db: database.db,
      queue,
      logger,
      batchSize: BATCH_SIZE,
      pollIntervalMs: 10,
      publishTimeoutMs: PUBLISH_TIMEOUT_MS,
    });
    return { sut, lines };
  };

  describe('dependency failures', () => {
    it('marks the events the queue confirmed before a failure and leaves the rest for the next cycle', async () => {
      // Arrange
      const ids = await seedEvents(3);
      const { queue, published } = makeRecordingQueue({ failOn: ids[1] });
      const { sut, lines } = makeSut(queue);

      // Act
      const count = await sut.runOnce();

      // Assert: nothing after the failed event was tried.
      expect(count).toBe(1);
      expect(published.map((message) => message.id)).toEqual([ids[0]]);
      expect(await pendingIds()).toEqual([ids[1], ids[2]]);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'outbox.publish_failed', pending: 2 }),
      );
    });

    it('publishes on the next cycle only the events a failed cycle left pending', async () => {
      // Arrange
      const ids = await seedEvents(3);
      const failing = makeRecordingQueue({ failOn: ids[1] });
      await makeSut(failing.queue).sut.runOnce();
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);

      // Act
      const count = await sut.runOnce();

      // Assert
      expect(count).toBe(2);
      expect(published.map((message) => message.id)).toEqual([ids[1], ids[2]]);
      expect(await pendingIds()).toEqual([]);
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

  describe('claim', () => {
    it('skips an event another relay claimed within the lease', async () => {
      // Arrange
      const ids = await seedEvents(1);
      await claimAt(ids, new Date());
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);

      // Act
      const count = await sut.runOnce();

      // Assert
      expect(count).toBe(0);
      expect(published).toEqual([]);
      expect(await pendingIds()).toEqual(ids);
    });

    it('publishes an event whose claim expired: the relay that took it is gone', async () => {
      // Arrange
      const ids = await seedEvents(1);
      await claimAt(ids, new Date(Date.now() - CLAIM_LEASE_MS - 1_000));
      const { queue, published } = makeRecordingQueue();
      const { sut } = makeSut(queue);

      // Act
      const count = await sut.runOnce();

      // Assert
      expect(count).toBe(1);
      expect(published.map((message) => message.id)).toEqual(ids);
      expect(await pendingIds()).toEqual([]);
    });

    it('holds no transaction while publishing: the database answers during a publish', async () => {
      // Arrange: PGlite serves one connection, so a query made inside a relay transaction would never return.
      await seedEvents(1);
      const pendingDuringPublish: string[][] = [];
      const { sut } = makeSut({
        publish: async () => {
          pendingDuringPublish.push(await pendingIds());
        },
      });

      // Act
      const count = await sut.runOnce();

      // Assert
      expect(count).toBe(1);
      expect(pendingDuringPublish).toHaveLength(1);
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
