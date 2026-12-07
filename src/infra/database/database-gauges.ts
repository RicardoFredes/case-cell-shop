import { isNull, sql } from 'drizzle-orm';
import type { AppDatabase } from './client.js';
import { deadLetterMessages } from './dead-letter.schema.js';
import { outboxEvents } from './outbox.schema.js';

/** Pending outbox events and the age of the oldest one (0 when none is pending). */
export async function readOutboxBacklog(db: AppDatabase) {
  const [row] = await db
    .select({
      pending: sql<number>`count(*)::int`,
      oldestAgeSeconds: sql<
        number | null
      >`extract(epoch from now() - min(${outboxEvents.createdAt}))::float8`,
    })
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt));
  return { pending: row?.pending ?? 0, oldestAgeSeconds: row?.oldestAgeSeconds ?? 0 };
}

/** Only the pending ones: a reprocessed or discarded message needs no one's attention. */
export async function countDeadLetters(db: AppDatabase): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(deadLetterMessages)
    .where(isNull(deadLetterMessages.resolvedAt));
  return row?.count ?? 0;
}
