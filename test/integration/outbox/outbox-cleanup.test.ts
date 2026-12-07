import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@test/helpers/database.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { OutboxCleanup } from '@/infra/database/outbox-cleanup.js';
import { outboxEvents } from '@/infra/database/schema.js';

const RETENTION_DAYS = 7;
const BATCH_SIZE = 2;
const MS_PER_DAY = 86_400_000;

const daysAgo = (days: number) => new Date(Date.now() - days * MS_PER_DAY);

describe('OutboxCleanup', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  /** One event per entry; `null` is an event still pending, created 30 days ago. */
  const seedEvents = async (publishedAt: (Date | null)[]) => {
    const ids = publishedAt.map(() => randomUUID());
    await database.db.insert(outboxEvents).values(
      ids.map((id, index) => ({
        id,
        type: 'order.placed',
        aggregateId: `order-${index}`,
        payload: {},
        correlationId: `corr-${index}`,
        createdAt: daysAgo(30),
        publishedAt: publishedAt[index],
      })),
    );
    return ids;
  };

  const remainingIds = async () =>
    (await database.db.select({ id: outboxEvents.id }).from(outboxEvents)).map((row) => row.id).sort();

  const makeSut = () => {
    const { logger, lines } = createTestLogger();
    const sut = new OutboxCleanup({
      db: database.db,
      logger,
      retentionDays: RETENTION_DAYS,
      batchSize: BATCH_SIZE,
    });
    return { sut, lines };
  };

  describe('business rules', () => {
    it('never deletes a pending event, however old it is', async () => {
      // Arrange
      const ids = await seedEvents([null]);
      const { sut } = makeSut();

      // Act
      const deleted = await sut.runOnce();

      // Assert
      expect(deleted).toBe(0);
      expect(await remainingIds()).toEqual(ids);
    });

    it('keeps an event published within the retention', async () => {
      // Arrange
      const ids = await seedEvents([daysAgo(RETENTION_DAYS - 1)]);
      const { sut, lines } = makeSut();

      // Act
      const deleted = await sut.runOnce();

      // Assert
      expect(deleted).toBe(0);
      expect(await remainingIds()).toEqual(ids);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'outbox.cleaned' }));
    });
  });

  describe('happy path', () => {
    it('deletes every event published before the retention, across more than one batch', async () => {
      // Arrange
      const expired = Array.from({ length: BATCH_SIZE * 2 + 1 }, () => daysAgo(RETENTION_DAYS + 1));
      const [recentId, pendingId] = await seedEvents([daysAgo(1), null, ...expired]);
      const { sut, lines } = makeSut();

      // Act
      const deleted = await sut.runOnce();

      // Assert
      expect(deleted).toBe(expired.length);
      expect(await remainingIds()).toEqual([recentId, pendingId].sort());
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'outbox.cleaned', count: expired.length }),
      );
    });
  });
});
