import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import type { Queue, QueueMessage } from '@/infra/queue/index.js';
import {
  DeadLetterAlreadyResolvedError,
  DeadLetterNotFoundError,
  QueueUnavailableError,
} from '@/modules/operations/errors.js';
import type { DeadLetterAdminRepository } from '@/modules/operations/repositories/dead-letter-admin.repository.js';
import { ReprocessDeadLetterUseCase } from './reprocess-dead-letter.use-case.js';

const ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const MESSAGE: QueueMessage = {
  id: 'evt-1',
  type: 'order.placed',
  payload: { orderId: 'o-1' },
  correlationId: 'corr-1',
};

type SutTypes = {
  sut: ReprocessDeadLetterUseCase;
  reprocess: ReturnType<typeof vi.fn<DeadLetterAdminRepository['reprocess']>>;
  publish: ReturnType<typeof vi.fn<Queue['publish']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

/** By default the row is pending: the repository hands the message to `deliver`, like the real one. */
const makeSut = (): SutTypes => {
  const { logger, lines } = createTestLogger();
  const reprocess = vi
    .fn<DeadLetterAdminRepository['reprocess']>()
    .mockImplementation(async (_id, deliver) => {
      await deliver(MESSAGE);
      return 'done';
    });
  const publish = vi.fn<Queue['publish']>().mockResolvedValue(undefined);
  const sut = new ReprocessDeadLetterUseCase({
    deadLetters: { reprocess },
    queue: { publish },
    publishTimeoutMs: 1_000,
    logger,
  });
  return { sut, reprocess, publish, lines };
};

describe('ReprocessDeadLetterUseCase', () => {
  describe('business rules', () => {
    it.each([
      { change: 'not_found' as const, error: DeadLetterNotFoundError },
      { change: 'already_resolved' as const, error: DeadLetterAlreadyResolvedError },
    ])('fails with $error.name and publishes nothing when the row is $change', async ({ change, error }) => {
      // Arrange
      const { sut, reprocess, publish } = makeSut();
      reprocess.mockResolvedValue(change);

      // Act
      const promise = sut.execute({ id: ID });

      // Assert
      await expect(promise).rejects.toBeInstanceOf(error);
      expect(publish).not.toHaveBeenCalled();
    });
  });

  describe('dependency failures', () => {
    it('fails with QueueUnavailableError when publishing fails, so the row stays pending', async () => {
      // Arrange
      const { sut, publish, lines } = makeSut();
      publish.mockRejectedValue(new Error('fila fora'));

      // Act
      const promise = sut.execute({ id: ID });

      // Assert
      await expect(promise).rejects.toBeInstanceOf(QueueUnavailableError);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'ops.action' }));
    });
  });

  describe('happy path', () => {
    it('publishes the original message and logs the action', async () => {
      // Arrange
      const { sut, publish, lines } = makeSut();

      // Act
      await sut.execute({ id: ID });

      // Assert
      expect(publish).toHaveBeenCalledWith(MESSAGE);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'ops.action', action: 'dead_letter.reprocess', targetId: ID }),
      );
    });
  });
});
