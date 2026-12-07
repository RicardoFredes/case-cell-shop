import { setTimeout as sleep } from 'node:timers/promises';
import type { Tracer } from '@opentelemetry/api';
import { and, asc, type InferSelectModel, inArray, isNull, or, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/outbox.schema.js';
import type { Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { withTimeout } from '@/shared/async/with-timeout.js';
import { noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

type OutboxEvent = InferSelectModel<typeof outboxEvents>;

export type OutboxRelayDeps = {
  db: AppDatabase;
  queue: Pick<Queue, 'publish'>;
  logger: Logger;
  batchSize: number;
  pollIntervalMs: number;
  publishTimeoutMs: number;
  tracer?: Tracer;
};

/**
 * Moves pending outbox events to the queue in three short steps: claim a batch, publish it, mark what the
 * queue confirmed. No transaction or connection is held while publishing, so a slow broker never holds the
 * database. An event is marked only after its publish was confirmed: a crash in between republishes it
 * once the claim expires. Duplicates are expected (at-least-once); losses are not.
 */
export class OutboxRelay {
  private readonly deps: OutboxRelayDeps;
  private readonly tracer: Tracer;
  /** Longer than the slowest cycle, so a claim only expires when the relay that made it is gone. */
  private readonly claimLeaseMs: number;
  private loop: Promise<void> | undefined;
  private readonly stopping = new AbortController();

  constructor(deps: OutboxRelayDeps) {
    this.deps = deps;
    this.tracer = deps.tracer ?? noopTracer;
    this.claimLeaseMs = (deps.batchSize + 1) * deps.publishTimeoutMs;
  }

  /** One cycle. Resolves the number of events published; a failure is logged and retried next cycle. */
  async runOnce(): Promise<number> {
    const { logger } = this.deps;
    try {
      const claimed = await this.claimBatch();
      if (claimed.length === 0) return 0;

      // A span only for cycles that publish: an idle poll every half second would bury the useful traces.
      const { publishedIds, failure } = await withSpan(
        this.tracer,
        'outbox.relay_cycle',
        () => this.publishInOrder(claimed),
        { 'outbox.events': claimed.length },
      );
      await this.settle(
        publishedIds,
        claimed.map((event) => event.id),
      );

      if (publishedIds.length > 0)
        logger.info({ event: 'outbox.published', count: publishedIds.length }, 'eventos publicados na fila');
      if (failure)
        logger.error(
          {
            event: 'outbox.publish_failed',
            err: failure.err,
            pending: claimed.length - publishedIds.length,
          },
          'falha ao publicar eventos do outbox',
        );
      return publishedIds.length;
    } catch (err) {
      // The database failed: whatever was claimed and not marked is published again when its claim expires.
      logger.error({ event: 'outbox.publish_failed', err }, 'falha ao publicar eventos do outbox');
      return 0;
    }
  }

  /**
   * One statement, so the row locks last only for it. SKIP LOCKED: concurrent relays never take the same
   * event.
   */
  private async claimBatch(): Promise<OutboxEvent[]> {
    const { db, batchSize } = this.deps;
    const claimable = db
      .select({ id: outboxEvents.id })
      .from(outboxEvents)
      .where(
        and(
          isNull(outboxEvents.publishedAt),
          or(
            isNull(outboxEvents.claimedAt),
            sql`${outboxEvents.claimedAt} < now() - (${this.claimLeaseMs}::integer * interval '1 millisecond')`,
          ),
        ),
      )
      .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id))
      .limit(batchSize)
      .for('update', { skipLocked: true });
    const claimed = await db
      .update(outboxEvents)
      .set({ claimedAt: sql`now()` })
      .where(inArray(outboxEvents.id, claimable))
      .returning();
    // RETURNING has no order of its own.
    return claimed.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  }

  /** Stops at the first failure: a broker that failed one publish would cost a timeout for each of the rest. */
  private async publishInOrder(
    events: OutboxEvent[],
  ): Promise<{ publishedIds: string[]; failure?: { err: unknown } }> {
    const { queue, publishTimeoutMs } = this.deps;
    const publishedIds: string[] = [];
    for (const event of events) {
      try {
        await withTimeout(
          () =>
            queue.publish({
              id: event.id,
              type: event.type,
              payload: event.payload,
              correlationId: event.correlationId,
              traceContext: event.traceContext ?? undefined,
            }),
          { ms: publishTimeoutMs, operation: 'queue.publish' },
        );
      } catch (err) {
        return { publishedIds, failure: { err } };
      }
      publishedIds.push(event.id);
    }
    return { publishedIds };
  }

  /** Marks the confirmed events and gives the others back, so the next cycle retries them right away. */
  private async settle(publishedIds: string[], claimedIds: string[]): Promise<void> {
    const { db } = this.deps;
    if (publishedIds.length > 0)
      await db
        .update(outboxEvents)
        .set({ publishedAt: sql`now()` })
        .where(inArray(outboxEvents.id, publishedIds));
    const unpublishedIds = claimedIds.filter((id) => !publishedIds.includes(id));
    if (unpublishedIds.length > 0)
      await db
        .update(outboxEvents)
        .set({ claimedAt: null })
        .where(and(inArray(outboxEvents.id, unpublishedIds), isNull(outboxEvents.publishedAt)));
  }

  /** Polls until `stop`. A full batch is followed right away by the next one, to drain a backlog fast. */
  start(): void {
    if (this.loop) return;
    this.loop = (async () => {
      while (!this.stopping.signal.aborted) {
        const published = await this.runOnce();
        if (published === this.deps.batchSize) continue;
        await sleep(this.deps.pollIntervalMs, undefined, { signal: this.stopping.signal }).catch(() => {});
      }
    })();
  }

  /** Waits for the cycle in progress, so no batch is left half published by the shutdown. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }
}
