import { and, asc, eq, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { type DeadLetterResolution, deadLetterMessages } from '@/infra/database/dead-letter.schema.js';
import type { QueueMessage } from '@/infra/queue/index.js';
import type {
  DeadLetterAdminRepository,
  DeadLetterChange,
  DeadLetterFilter,
  DeadLetterRecord,
  DeadLetterStatus,
} from './dead-letter-admin.repository.js';

type Row = typeof deadLetterMessages.$inferSelect;

export class DrizzleDeadLetterAdminRepository implements DeadLetterAdminRepository {
  constructor(private readonly db: AppDatabase) {}

  async list({
    status,
    page,
    limit,
    ...filter
  }: DeadLetterFilter & { status: DeadLetterStatus; page: number; limit: number }) {
    const where = and(
      ...conditions(filter),
      status === 'pending' ? isPending : isNotNull(deadLetterMessages.resolvedAt),
    );
    const [rows, [total]] = await Promise.all([
      this.db
        .select()
        .from(deadLetterMessages)
        .where(where)
        .orderBy(asc(deadLetterMessages.deadLetteredAt), asc(deadLetterMessages.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ count: sql<number>`count(*)::int` }).from(deadLetterMessages).where(where),
    ]);
    return { items: rows.map(toRecord), totalItems: total?.count ?? 0 };
  }

  async findPendingIds({ limit, ...filter }: DeadLetterFilter & { limit: number }): Promise<string[]> {
    const rows = await this.db
      .select({ id: deadLetterMessages.id })
      .from(deadLetterMessages)
      .where(and(...conditions(filter), isPending))
      .orderBy(asc(deadLetterMessages.deadLetteredAt), asc(deadLetterMessages.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  async reprocess(id: string, deliver: (message: QueueMessage) => Promise<void>): Promise<DeadLetterChange> {
    return this.db.transaction(async (tx) => {
      // The lock makes a concurrent reprocess wait and then see the row resolved: one publish per row.
      const [row] = await tx
        .select()
        .from(deadLetterMessages)
        .where(eq(deadLetterMessages.id, id))
        .for('update');
      if (!row) return 'not_found';
      if (row.resolvedAt) return 'already_resolved';
      // Published before the mark, inside the transaction: a failure rolls back and the row stays pending.
      // A crash after publishing republishes it later, which the idempotent consumer absorbs.
      await deliver(toRecord(row).message);
      await markResolved(tx, id, 'reprocessed');
      return 'done';
    });
  }

  async discard(id: string): Promise<DeadLetterChange> {
    const changed = await markResolved(this.db, id, 'discarded');
    if (changed) return 'done';
    const [row] = await this.db
      .select({ id: deadLetterMessages.id })
      .from(deadLetterMessages)
      .where(eq(deadLetterMessages.id, id));
    return row ? 'already_resolved' : 'not_found';
  }
}

const isPending = isNull(deadLetterMessages.resolvedAt);

function conditions({ type, reason }: DeadLetterFilter): (SQL | undefined)[] {
  return [
    type === undefined ? undefined : eq(deadLetterMessages.type, type),
    reason === undefined ? undefined : eq(deadLetterMessages.reason, reason),
  ];
}

async function markResolved(
  db: Pick<AppDatabase, 'update'>,
  id: string,
  resolution: DeadLetterResolution,
): Promise<boolean> {
  const changed = await db
    .update(deadLetterMessages)
    .set({ resolvedAt: sql`now()`, resolution })
    .where(and(eq(deadLetterMessages.id, id), isPending))
    .returning({ id: deadLetterMessages.id });
  return changed.length > 0;
}

function toRecord(row: Row): DeadLetterRecord {
  return {
    id: row.id,
    message: { id: row.messageId, type: row.type, payload: row.payload, correlationId: row.correlationId },
    attempts: row.attempts,
    reason: row.reason,
    lastError: row.lastError,
    deadLetteredAt: row.deadLetteredAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolution: row.resolution,
  };
}
