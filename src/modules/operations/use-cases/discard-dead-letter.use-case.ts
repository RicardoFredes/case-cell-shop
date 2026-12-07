import type { Logger } from '@/infra/telemetry/logger.js';
import { DeadLetterAlreadyResolvedError, DeadLetterNotFoundError } from '@/modules/operations/errors.js';
import type { DeadLetterAdminRepository } from '@/modules/operations/repositories/dead-letter-admin.repository.js';

/** For a message reprocessing cannot fix (e.g. an invalid payload): marked, never deleted. */
export class DiscardDeadLetterUseCase {
  private readonly deadLetters: Pick<DeadLetterAdminRepository, 'discard'>;
  private readonly logger: Logger;

  constructor({
    deadLetters,
    logger,
  }: { deadLetters: Pick<DeadLetterAdminRepository, 'discard'>; logger: Logger }) {
    this.deadLetters = deadLetters;
    this.logger = logger;
  }

  async execute({ id, note }: { id: string; note: string }): Promise<void> {
    const change = await this.deadLetters.discard(id);
    if (change === 'not_found') throw new DeadLetterNotFoundError(id);
    if (change === 'already_resolved') throw new DeadLetterAlreadyResolvedError(id);
    this.logger.warn(
      { event: 'ops.action', action: 'dead_letter.discard', targetType: 'dead_letter', targetId: id, note },
      'mensagem da DLQ descartada',
    );
  }
}
