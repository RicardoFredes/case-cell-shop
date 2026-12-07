import { integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { DeadLetterReason } from '@/infra/queue/dead-letter.js';

/** `reprocessed`: published to the queue again; `discarded`: an operator decided it cannot be fixed. */
export type DeadLetterResolution = 'reprocessed' | 'discarded';

/**
 * Queue messages that gave up, kept for analysis and reprocessing. No unique `message_id`: the same message
 * may die more than once (the relay can deliver it again), and every occurrence counts.
 */
export const deadLetterMessages = pgTable('dead_letter_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  messageId: text('message_id').notNull(),
  type: text('type').notNull(),
  /** The original body, as published, so the message can be reprocessed. */
  payload: jsonb('payload').notNull(),
  correlationId: text('correlation_id').notNull(),
  attempts: integer('attempts').notNull(),
  reason: text('reason').$type<DeadLetterReason>().notNull(),
  lastError: text('last_error').notNull(),
  deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }).notNull().defaultNow(),
  /** Null while pending. Resolved rows are kept, never deleted: they are the history of what went wrong. */
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolution: text('resolution').$type<DeadLetterResolution>(),
});
