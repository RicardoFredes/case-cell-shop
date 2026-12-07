import { sql } from 'drizzle-orm';
import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Transactional outbox: an event is written in the same transaction as the change it describes, so there is
 * never a change without its event nor an event without its change. A relay claims it, publishes it to the
 * queue and fills `published_at`. Shared by every module; each one owns the payload schema of its own events.
 */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    /** Also the event id inside the payload: consumers deduplicate by it. */
    id: uuid('id').primaryKey(),
    type: text('type').notNull(),
    /** Id of the entity the event is about (e.g. the order id). */
    aggregateId: text('aggregate_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    /** Links the asynchronous processing back to the request that caused it. */
    correlationId: text('correlation_id').notNull(),
    /**
     * W3C trace context (`traceparent`, `tracestate`) of the request that wrote the event, so the worker
     * continues the same trace. `null` for events written without an active trace.
     */
    traceContext: jsonb('trace_context').$type<Record<string, string>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When a relay took the event to publish it. A claim older than the relay's lease is void: the relay
     * that made it crashed, and another one takes the event again.
     */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** `null` while pending. */
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  // Partial index: the relay scans only pending events, never the published history.
  (table) => [
    index('outbox_events_pending_idx').on(table.createdAt).where(sql`${table.publishedAt} is null`),
  ],
);
