import type { DeadLetterResolution } from '@/infra/database/dead-letter.schema.js';
import type { DeadLetterReason, QueueMessage } from '@/infra/queue/index.js';

export type DeadLetterStatus = 'pending' | 'resolved';

export type DeadLetterRecord = {
  id: string;
  message: QueueMessage;
  attempts: number;
  reason: DeadLetterReason;
  lastError: string;
  /** ISO 8601. */
  deadLetteredAt: string;
  /** ISO 8601; `null` while pending. */
  resolvedAt: string | null;
  resolution: DeadLetterResolution | null;
};

export type DeadLetterFilter = { type?: string; reason?: DeadLetterReason };

/** `already_resolved`: someone reprocessed or discarded it first (or the row changed in between). */
export type DeadLetterChange = 'done' | 'not_found' | 'already_resolved';

export interface DeadLetterAdminRepository {
  /** Oldest first. */
  list(
    query: DeadLetterFilter & { status: DeadLetterStatus; page: number; limit: number },
  ): Promise<{ items: DeadLetterRecord[]; totalItems: number }>;

  /** Ids of pending rows, oldest first, for a batch. */
  findPendingIds(query: DeadLetterFilter & { limit: number }): Promise<string[]>;

  /**
   * Locks the pending row, runs `deliver` with the original message and marks it `reprocessed`, all in one
   * transaction: if `deliver` throws, the row stays pending and the error propagates.
   */
  reprocess(id: string, deliver: (message: QueueMessage) => Promise<void>): Promise<DeadLetterChange>;

  discard(id: string): Promise<DeadLetterChange>;
}
