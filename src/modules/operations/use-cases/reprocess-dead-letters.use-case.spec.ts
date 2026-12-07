import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import { DeadLetterAlreadyResolvedError, QueueUnavailableError } from '@/modules/operations/errors.js';
import type { DeadLetterAdminRepository } from '@/modules/operations/repositories/dead-letter-admin.repository.js';
import type { ReprocessDeadLetterUseCase } from './reprocess-dead-letter.use-case.js';
import { ReprocessDeadLettersUseCase } from './reprocess-dead-letters.use-case.js';

type SutTypes = {
  sut: ReprocessDeadLettersUseCase;
  findPendingIds: ReturnType<typeof vi.fn<DeadLetterAdminRepository['findPendingIds']>>;
  reprocessOne: ReturnType<typeof vi.fn<ReprocessDeadLetterUseCase['execute']>>;
};

const makeSut = (ids = ['a', 'b', 'c']): SutTypes => {
  const { logger } = createTestLogger();
  const findPendingIds = vi.fn<DeadLetterAdminRepository['findPendingIds']>().mockResolvedValue(ids);
  const reprocessOne = vi.fn<ReprocessDeadLetterUseCase['execute']>().mockResolvedValue(undefined);
  const sut = new ReprocessDeadLettersUseCase({
    deadLetters: { findPendingIds },
    reprocessOne: { execute: reprocessOne },
    logger,
  });
  return { sut, findPendingIds, reprocessOne };
};

describe('ReprocessDeadLettersUseCase', () => {
  describe('dependency failures', () => {
    it('goes on with the batch when one message fails to publish', async () => {
      // Arrange
      const { sut, reprocessOne } = makeSut();
      reprocessOne.mockRejectedValueOnce(new QueueUnavailableError(new Error('fila fora')));

      // Act
      const result = await sut.execute({ limit: 10 });

      // Assert
      expect(reprocessOne).toHaveBeenCalledTimes(3);
      expect(result).toEqual({ reprocessed: 2, failed: 1 });
    });
  });

  describe('edge cases', () => {
    it('counts nothing for a message someone else resolved since the listing', async () => {
      // Arrange
      const { sut, reprocessOne } = makeSut(['a']);
      reprocessOne.mockRejectedValue(new DeadLetterAlreadyResolvedError('a'));

      // Act
      const result = await sut.execute({ limit: 10 });

      // Assert
      expect(result).toEqual({ reprocessed: 0, failed: 0 });
    });
  });

  describe('happy path', () => {
    it('reprocesses the pending messages of the filter, oldest first', async () => {
      // Arrange
      const { sut, findPendingIds, reprocessOne } = makeSut();

      // Act
      const result = await sut.execute({ type: 'order.placed', reason: 'max_attempts', limit: 3 });

      // Assert
      expect(findPendingIds).toHaveBeenCalledWith({ type: 'order.placed', reason: 'max_attempts', limit: 3 });
      expect(reprocessOne.mock.calls.map(([input]) => input.id)).toEqual(['a', 'b', 'c']);
      expect(result).toEqual({ reprocessed: 3, failed: 0 });
    });
  });
});
