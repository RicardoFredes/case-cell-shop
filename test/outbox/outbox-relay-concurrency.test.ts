import { randomUUID } from 'node:crypto';
import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { outboxEvents } from '@/infra/database/schema.js';
import type { QueueMessage } from '@/infra/queue/index.js';

/**
 * PGlite serves one connection at a time, so there the test proves the rule. Two relays racing for the
 * same rows only happens on PostgreSQL (`TEST_DATABASE_URL`).
 */
const backends = [
  { name: 'PGlite', url: undefined },
  ...(process.env.TEST_DATABASE_URL ? [{ name: 'PostgreSQL', url: process.env.TEST_DATABASE_URL }] : []),
];

describe.each(backends)('OutboxRelay under concurrency ($name)', ({ url }) => {
  let database: Database;

  beforeEach(async () => {
    const { logger } = createTestLogger();
    database = await createDatabase({ logger, url, poolMax: 10, connectionTimeoutMs: 10_000 });
    await migrateDatabase(database, logger);
    // The test PostgreSQL is shared across runs: each test starts from an empty outbox.
    await database.db.delete(outboxEvents);
  });
  afterEach(() => database.close());

  it('publishes each event exactly once when two relays run at the same time (SKIP LOCKED)', async () => {
    // Arrange
    const ids = Array.from({ length: 20 }, () => randomUUID());
    await database.db
      .insert(outboxEvents)
      .values(
        ids.map((id) => ({ id, type: 'order.placed', aggregateId: id, payload: {}, correlationId: id })),
      );
    const published: QueueMessage[] = [];
    // Slow publish keeps each relay's rows locked long enough for the other one to run into them.
    const queue = {
      publish: async (message: QueueMessage) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        published.push(message);
      },
    };
    const makeRelay = () =>
      new OutboxRelay({
        db: database.db,
        queue,
        logger: createTestLogger().logger,
        batchSize: 10,
        pollIntervalMs: 10,
        publishTimeoutMs: 1_000,
      });

    // Act
    const counts = await Promise.all([makeRelay().runOnce(), makeRelay().runOnce()]);
    const leftover = await makeRelay().runOnce();

    // Assert
    expect(counts[0] + counts[1] + leftover).toBe(20);
    expect(published.map((message) => message.id).sort()).toEqual([...ids].sort());
  });
});
