import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/outbox.schema.js';
import type { Logger } from '@/infra/telemetry/logger.js';

const MS_PER_DAY = 86_400_000;

export type OutboxCleanupDeps = {
  db: AppDatabase;
  logger: Logger;
  /** How long a published event is kept, for whoever investigates an order. */
  retentionDays: number;
  /** Rows per delete, so no statement holds locks or bloats the WAL for long. */
  batchSize: number;
};

/**
 * Deletes outbox events published longer ago than the retention. Pending events are never touched, whatever
 * their age: an event leaves the table only after the queue confirmed it.
 */
export class OutboxCleanup {
  private readonly deps: OutboxCleanupDeps;

  constructor(deps: OutboxCleanupDeps) {
    this.deps = deps;
  }

  /** One cycle. Resolves the number of events deleted. */
  async runOnce(): Promise<number> {
    const { db, logger, retentionDays, batchSize } = this.deps;
    const retentionMs = retentionDays * MS_PER_DAY;
    let deleted = 0;
    let lastBatch: number;
    do {
      const expired = db
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            isNotNull(outboxEvents.publishedAt),
            sql`${outboxEvents.publishedAt} < now() - (${retentionMs}::bigint * interval '1 millisecond')`,
          ),
        )
        .limit(batchSize);
      const rows = await db
        .delete(outboxEvents)
        .where(inArray(outboxEvents.id, expired))
        .returning({ id: outboxEvents.id });
      lastBatch = rows.length;
      deleted += lastBatch;
    } while (lastBatch === batchSize);
    if (deleted > 0)
      logger.info(
        { event: 'outbox.cleaned', count: deleted, retentionDays },
        'eventos antigos do outbox apagados',
      );
    return deleted;
  }
}
