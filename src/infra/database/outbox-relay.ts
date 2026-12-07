import { setTimeout as sleep } from 'node:timers/promises';
import type { Tracer } from '@opentelemetry/api';
import { asc, inArray, isNull, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/outbox.schema.js';
import type { Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { withTimeout } from '@/shared/async/with-timeout.js';
import { noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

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
 * Moves pending outbox events to the queue. Publishes before marking them, in the same transaction that
 * locks them: a crash in between republishes the batch on the next cycle. Duplicates are expected
 * (at-least-once); losses are not.
 */
export class OutboxRelay {
  private readonly deps: OutboxRelayDeps;
  private readonly tracer: Tracer;
  private loop: Promise<void> | undefined;
  private readonly stopping = new AbortController();

  constructor(deps: OutboxRelayDeps) {
    this.deps = deps;
    this.tracer = deps.tracer ?? noopTracer;
  }

  /** One cycle. Resolves the number of events published; a failure is logged and retried next cycle. */
  async runOnce(): Promise<number> {
    const { db, queue, logger, batchSize, publishTimeoutMs } = this.deps;
    try {
      const published = await db.transaction(async (tx) => {
        // SKIP LOCKED: concurrent relays (several API replicas) never take the same event; each one skips
        // the rows another is publishing.
        const pending = await tx
          .select()
          .from(outboxEvents)
          .where(isNull(outboxEvents.publishedAt))
          .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id))
          .limit(batchSize)
          .for('update', { skipLocked: true });
        if (pending.length === 0) return 0;

        // A span only for cycles that publish: an idle poll every half second would bury the useful traces.
        await withSpan(
          this.tracer,
          'outbox.relay_cycle',
          async () => {
            for (const event of pending) {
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
            }
          },
          { 'outbox.events': pending.length },
        );
        await tx
          .update(outboxEvents)
          .set({ publishedAt: sql`now()` })
          .where(
            inArray(
              outboxEvents.id,
              pending.map((event) => event.id),
            ),
          );
        return pending.length;
      });
      if (published > 0)
        logger.info({ event: 'outbox.published', count: published }, 'eventos publicados na fila');
      return published;
    } catch (err) {
      // Rolled back: nothing is marked, so the whole batch is retried on the next cycle.
      logger.error({ event: 'outbox.publish_failed', err }, 'falha ao publicar eventos do outbox');
      return 0;
    }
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
