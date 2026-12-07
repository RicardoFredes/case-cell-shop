import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import type { MessageHandler, Queue, QueueMessage } from '@/infra/queue/index.js';
import { BackgroundWorker, type WorkerTrigger } from './background-worker.js';

const INTERVAL_MS = 1_000;

type SutTypes = {
  sut: BackgroundWorker;
  lines: ReturnType<typeof createTestLogger>['lines'];
  /** Moves the worker's clock forward, to give a cycle a duration. */
  advance: (ms: number) => void;
};

const makeSut = (trigger: WorkerTrigger): SutTypes => {
  const { logger, lines } = createTestLogger();
  let clock = 0;
  // Resolves at once while running and rejects once stopped, like the real abortable sleep.
  const sleep = async (_ms: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const sut = new BackgroundWorker({ name: 'test', logger, trigger, now: () => clock, sleep });
  return {
    sut,
    lines,
    advance: (ms) => {
      clock += ms;
    },
  };
};

const makeRun = () => vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined);

describe('BackgroundWorker', () => {
  describe('interval trigger', () => {
    it('logs worker.cycle_failed as an error and still runs the next cycle', async () => {
      // Arrange
      const run = makeRun().mockRejectedValueOnce(new Error('banco fora'));
      const { sut, lines } = makeSut({ type: 'interval', intervalMs: INTERVAL_MS, run });

      // Act
      sut.start();
      await vi.waitFor(() => expect(run.mock.calls.length).toBeGreaterThanOrEqual(2));
      await sut.stop();

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'worker.cycle_failed', worker: 'test' }),
      );
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'periodic_task.failed' }));
    });

    it('logs worker.cycle_overrun as a warning when a cycle takes longer than the interval', async () => {
      // Arrange
      let advance: SutTypes['advance'] = () => {};
      const run = vi.fn<() => Promise<unknown>>().mockImplementation(async () => advance(INTERVAL_MS + 500));
      const sutTypes = makeSut({ type: 'interval', intervalMs: INTERVAL_MS, run });
      advance = sutTypes.advance;

      // Act
      sutTypes.sut.start();
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      await sutTypes.sut.stop();

      // Assert
      expect(sutTypes.lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'worker.cycle_overrun',
          worker: 'test',
          durationMs: 1_500,
          intervalMs: INTERVAL_MS,
        }),
      );
    });

    it('runs nothing and logs nothing before start', () => {
      // Arrange
      const run = makeRun();

      // Act
      const { lines } = makeSut({ type: 'interval', intervalMs: INTERVAL_MS, run });

      // Assert
      expect(run).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it('runs a cycle at once and logs started, cycle_completed and stopped with the worker name', async () => {
      // Arrange
      const run = makeRun();
      const { sut, lines } = makeSut({ type: 'interval', intervalMs: INTERVAL_MS, run });

      // Act
      sut.start();
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      await sut.stop();

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          event: 'worker.started',
          worker: 'test',
          trigger: 'interval',
        }),
      );
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'debug', event: 'worker.cycle_completed', worker: 'test' }),
      );
      expect(lines.at(-1)).toMatchObject({ level: 'info', event: 'worker.stopped', worker: 'test' });
    });
  });

  describe('queue trigger', () => {
    it('lets a failed message reach the queue, which owns the retry', async () => {
      // Arrange
      const consume = vi.fn<Queue['consume']>();
      const failure = new Error('ERP fora');
      const handle = vi.fn<MessageHandler>().mockRejectedValue(failure);
      const { sut } = makeSut({ type: 'queue', queue: { consume }, handle });
      sut.start();
      const message: QueueMessage = {
        id: 'evt-1',
        type: 'order.placed',
        payload: {},
        correlationId: 'corr-1',
      };

      // Act
      const promise = consume.mock.calls[0]?.[0](message, { attempt: 1 });

      // Assert
      await expect(promise).rejects.toBe(failure);
    });

    it('registers the handler in the queue only once, however many times it is started', () => {
      // Arrange
      const consume = vi.fn<Queue['consume']>();
      const handle = vi.fn<MessageHandler>().mockResolvedValue(undefined);
      const { sut } = makeSut({ type: 'queue', queue: { consume }, handle });

      // Act
      sut.start();
      sut.start();

      // Assert
      expect(consume).toHaveBeenCalledTimes(1);
      expect(consume).toHaveBeenCalledWith(handle);
    });
  });

  describe('loop trigger', () => {
    it('starts and stops the loop it was given', async () => {
      // Arrange
      const start = vi.fn<() => void>();
      const stop = vi.fn<() => Promise<void>>().mockResolvedValue();
      const { sut, lines } = makeSut({ type: 'loop', start, stop });

      // Act
      sut.start();
      await sut.stop();

      // Assert
      expect(start).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(lines.map((line) => line.event)).toEqual(['worker.started', 'worker.stopped']);
    });
  });
});
