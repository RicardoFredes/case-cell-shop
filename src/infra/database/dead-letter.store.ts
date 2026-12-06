import type { AppDatabase } from '@/infra/database/client.js';
import { deadLetterMessages } from '@/infra/database/dead-letter.schema.js';
import type { DeadLetter, DeadLetterStore } from '@/infra/queue/index.js';

/** Long enough for any useful message; a runaway error text cannot bloat the table. */
const MAX_ERROR_LENGTH = 1_000;

export class DrizzleDeadLetterStore implements DeadLetterStore {
  constructor(private readonly db: AppDatabase) {}

  async save({ message, attempts, reason, lastError }: DeadLetter): Promise<void> {
    await this.db.insert(deadLetterMessages).values({
      messageId: message.id,
      type: message.type,
      payload: message.payload,
      correlationId: message.correlationId,
      attempts,
      reason,
      lastError: lastError.slice(0, MAX_ERROR_LENGTH),
    });
  }
}
