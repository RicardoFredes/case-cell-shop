import type { QueueMessage } from './queue.js';

/**
 * Why a message gave up: retries ran out, the handler said retrying cannot help, or the queue closed while
 * the message waited for a retry.
 */
export type DeadLetterReason = 'max_attempts' | 'non_retryable' | 'shutdown';

export type DeadLetter = {
  message: QueueMessage;
  /** Deliveries made before giving up. */
  attempts: number;
  reason: DeadLetterReason;
  lastError: string;
};

/** Where dead messages are kept for analysis and reprocessing; it must outlive the process. */
export interface DeadLetterStore {
  save(letter: DeadLetter): Promise<void>;
}
