import type { Logger } from '@/infra/telemetry/logger.js';
import { DeadLetterAlreadyResolvedError } from '@/modules/operations/errors.js';
import type {
  DeadLetterAdminRepository,
  DeadLetterFilter,
} from '@/modules/operations/repositories/dead-letter-admin.repository.js';
import type { ReprocessDeadLetterUseCase } from './reprocess-dead-letter.use-case.js';

type ReprocessDeadLettersDeps = {
  deadLetters: Pick<DeadLetterAdminRepository, 'findPendingIds'>;
  reprocessOne: Pick<ReprocessDeadLetterUseCase, 'execute'>;
  logger: Logger;
};

export type ReprocessBatchResult = { reprocessed: number; failed: number };

/**
 * Reprocesses pending DLQ messages oldest first, one transaction each: after an outage, one message that
 * still fails to publish stays pending and does not stop the others.
 */
export class ReprocessDeadLettersUseCase {
  private readonly deps: ReprocessDeadLettersDeps;

  constructor(deps: ReprocessDeadLettersDeps) {
    this.deps = deps;
  }

  async execute(input: DeadLetterFilter & { limit: number }): Promise<ReprocessBatchResult> {
    const { deadLetters, reprocessOne, logger } = this.deps;
    const ids = await deadLetters.findPendingIds(input);
    const result: ReprocessBatchResult = { reprocessed: 0, failed: 0 };
    for (const id of ids) {
      try {
        await reprocessOne.execute({ id });
        result.reprocessed += 1;
      } catch (err) {
        // Resolved by someone else since the listing: nothing left to do, and nothing failed.
        if (err instanceof DeadLetterAlreadyResolvedError) continue;
        result.failed += 1;
        logger.error(
          { event: 'ops.dead_letter_reprocess_failed', deadLetterId: id, err },
          'falha ao reprocessar mensagem da DLQ; continua pendente',
        );
      }
    }
    return result;
  }
}
