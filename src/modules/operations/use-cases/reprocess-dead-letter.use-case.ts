import type { Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import {
  DeadLetterAlreadyResolvedError,
  DeadLetterNotFoundError,
  QueueUnavailableError,
} from '@/modules/operations/errors.js';
import type { DeadLetterAdminRepository } from '@/modules/operations/repositories/dead-letter-admin.repository.js';
import { withTimeout } from '@/shared/async/with-timeout.js';

type ReprocessDeadLetterDeps = {
  deadLetters: Pick<DeadLetterAdminRepository, 'reprocess'>;
  queue: Pick<Queue, 'publish'>;
  /** Deadline to publish the message again; past it the row stays pending. */
  publishTimeoutMs: number;
  logger: Logger;
};

/**
 * Publishes a DLQ message to the queue again, with its original id: the consumer deduplicates by it, so a
 * message whose order already moved on changes nothing. Marked `reprocessed` only once published.
 */
export class ReprocessDeadLetterUseCase {
  private readonly deps: ReprocessDeadLetterDeps;

  constructor(deps: ReprocessDeadLetterDeps) {
    this.deps = deps;
  }

  async execute({ id }: { id: string }): Promise<void> {
    const { deadLetters, queue, publishTimeoutMs, logger } = this.deps;
    let change: Awaited<ReturnType<DeadLetterAdminRepository['reprocess']>>;
    try {
      change = await deadLetters.reprocess(id, (message) =>
        withTimeout(() => queue.publish(message), { ms: publishTimeoutMs, operation: 'queue.publish' }),
      );
    } catch (err) {
      throw new QueueUnavailableError(err);
    }
    if (change === 'not_found') throw new DeadLetterNotFoundError(id);
    if (change === 'already_resolved') throw new DeadLetterAlreadyResolvedError(id);
    logger.warn(
      { event: 'ops.action', action: 'dead_letter.reprocess', targetType: 'dead_letter', targetId: id },
      'mensagem da DLQ reprocessada',
    );
  }
}
