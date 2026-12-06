import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import { PeriodicTask } from './periodic-task.js';

type SutTypes = {
  sut: PeriodicTask;
  run: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

const makeSut = (run = vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined)): SutTypes => {
  const { logger, lines } = createTestLogger();
  // Resolves at once while running and rejects once stopped, like the real abortable sleep.
  const sleep = async (_ms: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const sut = new PeriodicTask({ name: 'test', intervalMs: 1_000, run, logger, sleep });
  return { sut, run, lines };
};

describe('PeriodicTask', () => {
  describe('dependency failures', () => {
    it('logs a failed cycle and runs the next one', async () => {
      // Arrange
      const run = vi
        .fn<() => Promise<unknown>>()
        .mockRejectedValueOnce(new Error('banco fora'))
        .mockResolvedValue(undefined);
      const { sut, lines } = makeSut(run);

      // Act
      sut.start();
      await vi.waitFor(() => expect(run.mock.calls.length).toBeGreaterThanOrEqual(2));
      await sut.stop();

      // Assert
      expect(lines).toContainEqual(expect.objectContaining({ event: 'periodic_task.failed', task: 'test' }));
    });
  });

  describe('edge cases', () => {
    it('waits for the cycle in progress on stop and starts no other', async () => {
      // Arrange
      let finishCycle = () => {};
      const cycle = new Promise<void>((resolve) => {
        finishCycle = resolve;
      });
      const run = vi.fn<() => Promise<unknown>>().mockReturnValue(cycle);
      const { sut } = makeSut(run);
      sut.start();
      const stopped = vi.fn();

      // Act
      const stopping = sut.stop().then(stopped);
      await new Promise((resolve) => setImmediate(resolve));
      const stoppedBeforeCycleEnded = stopped.mock.calls.length;
      finishCycle();
      await stopping;

      // Assert
      expect(stoppedBeforeCycleEnded).toBe(0);
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
});
