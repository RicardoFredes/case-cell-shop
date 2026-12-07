import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { DeadLetter, DeadLetterStore } from './dead-letter.js';
import { NonRetryableMessageError } from './errors.js';
import { MemoryQueue, type SetTimer } from './memory-queue.js';
import type { QueueMessage, RetryPolicy } from './queue.js';

const makeMessage = (id: string): QueueMessage => ({
  id,
  type: 'order.placed',
  payload: { id },
  correlationId: `corr-${id}`,
});

/** A promise resolved from outside, to hold a handler until the test releases it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 };

/** Timers the test fires by hand, so a retry happens only when the test says so. */
function manualTimers() {
  const scheduled: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const setTimer: SetTimer = (fn, ms) => {
    const entry = { fn, ms, cancelled: false };
    scheduled.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  };
  /** Fires every pending timer, as if their delay had passed. */
  const fireAll = () => {
    for (const entry of scheduled.splice(0)) if (!entry.cancelled) entry.fn();
  };
  return { setTimer, scheduled, fireAll };
}

/** Waits until the queue has delivered enough for the assertion to hold (no fixed sleep: CI can be slow). */
const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 1_000, interval: 1 });

const makeSut = ({ save }: { save?: DeadLetterStore['save'] } = {}) => {
  const { logger, lines } = createTestLogger();
  const deadLetters: DeadLetter[] = [];
  const store: DeadLetterStore = {
    save:
      save ??
      (async (letter) => {
        deadLetters.push(letter);
      }),
  };
  const timers = manualTimers();
  const { telemetry, metric } = createTestTelemetry();
  // random 0.5: the delay is half the exponential ceiling (attempt 1 → 50 ms, attempt 2 → 100 ms).
  const sut = new MemoryQueue({
    logger,
    retry: RETRY,
    deadLetters: store,
    random: () => 0.5,
    setTimer: timers.setTimer,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, lines, deadLetters, timers, metric };
};

describe('MemoryQueue', () => {
  describe('invalid input', () => {
    it('rejects a publish after close', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.close();

      // Act
      const promise = sut.publish(makeMessage('1'));

      // Assert
      await expect(promise).rejects.toThrow('fila fechada');
    });

    it('refuses a second consumer', () => {
      // Arrange
      const { sut } = makeSut();
      sut.consume(async () => {});

      // Act
      const act = () => sut.consume(async () => {});

      // Assert
      expect(act).toThrow('já tem um consumidor');
    });
  });

  describe('dependency failures', () => {
    it('sends a NonRetryableMessageError straight to the DLQ, without retry', async () => {
      // Arrange
      const { sut, deadLetters, timers } = makeSut();
      sut.consume(async () => {
        throw new NonRetryableMessageError('invalid_payload');
      });

      // Act
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(deadLetters).toHaveLength(1));

      // Assert
      expect(timers.scheduled).toHaveLength(0);
      expect(deadLetters).toEqual([
        {
          message: makeMessage('1'),
          attempts: 1,
          reason: 'non_retryable',
          lastError: 'mensagem sem retry: invalid_payload',
        },
      ]);
    });

    it('retries with backoff up to maxAttempts, then sends the message to the DLQ', async () => {
      // Arrange
      const { sut, deadLetters, timers, lines } = makeSut();
      const attempts: number[] = [];
      sut.consume(async (_, { attempt }) => {
        attempts.push(attempt);
        throw new Error(`falha ${attempt}`);
      });

      // Act
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(timers.scheduled).toHaveLength(1));
      const firstDelay = timers.scheduled[0]?.ms;
      timers.fireAll();
      await eventually(() => expect(timers.scheduled).toHaveLength(1));
      const secondDelay = timers.scheduled[0]?.ms;
      timers.fireAll();
      await eventually(() => expect(deadLetters).toHaveLength(1));

      // Assert
      expect(attempts).toEqual([1, 2, 3]);
      expect([firstDelay, secondDelay]).toEqual([50, 100]);
      expect(timers.scheduled).toHaveLength(0);
      expect(deadLetters).toEqual([
        { message: makeMessage('1'), attempts: 3, reason: 'max_attempts', lastError: 'falha 3' },
      ]);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'error',
          event: 'queue.dead_lettered',
          messageId: '1',
          correlationId: 'corr-1',
          reason: 'max_attempts',
        }),
      );
    });

    it('logs the whole message at fatal level when the DLQ cannot save it, and goes on', async () => {
      // Arrange
      const { sut, lines } = makeSut({
        save: async () => {
          throw new Error('banco fora');
        },
      });
      const handled: string[] = [];
      sut.consume(async (message) => {
        if (message.id === '1') throw new NonRetryableMessageError('invalid_payload');
        handled.push(message.id);
      });

      // Act
      await sut.publish(makeMessage('1'));
      await sut.publish(makeMessage('2'));
      await sut.close();

      // Assert
      expect(handled).toEqual(['2']);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'fatal',
          event: 'queue.dead_letter_failed',
          message: makeMessage('1'),
        }),
      );
    });
  });

  describe('edge cases', () => {
    it('sends a message waiting for retry to the DLQ on close, without waiting for its delay', async () => {
      // Arrange
      const { sut, deadLetters, timers } = makeSut();
      sut.consume(async () => {
        throw new Error('banco fora');
      });
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(timers.scheduled).toHaveLength(1));

      // Act
      await sut.close();

      // Assert
      expect(timers.scheduled[0]?.cancelled).toBe(true);
      expect(deadLetters).toEqual([
        { message: makeMessage('1'), attempts: 1, reason: 'shutdown', lastError: 'banco fora' },
      ]);
    });

    it('keeps delivering other messages while one waits for its retry', async () => {
      // Arrange
      const { sut } = makeSut();
      const handled: string[] = [];
      sut.consume(async (message) => {
        if (message.id === '1') throw new Error('banco fora');
        handled.push(message.id);
      });

      // Act
      await sut.publish(makeMessage('1'));
      await sut.publish(makeMessage('2'));
      await sut.publish(makeMessage('3'));
      await eventually(() => expect(handled).toHaveLength(2));

      // Assert
      expect(handled).toEqual(['2', '3']);
    });

    it('close waits for the message being handled', async () => {
      // Arrange
      const { sut } = makeSut();
      const release = deferred();
      let finished = false;
      sut.consume(async () => {
        await release.promise;
        finished = true;
      });
      await sut.publish(makeMessage('1'));

      // Act
      const closing = sut.close();
      release.resolve();
      await closing;

      // Assert
      expect(finished).toBe(true);
    });

    it('keeps messages published before the consumer and delivers them once it arrives', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.publish(makeMessage('1'));
      await sut.publish(makeMessage('2'));
      const handled: string[] = [];

      // Act
      sut.consume(async (message) => {
        handled.push(message.id);
      });
      await sut.close();

      // Assert
      expect(handled).toEqual(['1', '2']);
    });

    it('never runs the handler on the publisher stack', async () => {
      // Arrange
      const { sut } = makeSut();
      let handled = false;
      sut.consume(async () => {
        handled = true;
      });

      // Act
      await sut.publish(makeMessage('1'));
      const handledRightAfterPublish = handled;
      await sut.close();

      // Assert
      expect(handledRightAfterPublish).toBe(false);
      expect(handled).toBe(true);
    });
  });

  describe('happy path', () => {
    it('delivers again with attempt 2 after one failure, without the DLQ', async () => {
      // Arrange
      const { sut, deadLetters, timers, lines } = makeSut();
      const attempts: number[] = [];
      sut.consume(async (_, { attempt }) => {
        attempts.push(attempt);
        if (attempt === 1) throw new Error('banco fora');
      });

      // Act
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(timers.scheduled).toHaveLength(1));
      timers.fireAll();
      await sut.close();

      // Assert
      expect(attempts).toEqual([1, 2]);
      expect(deadLetters).toEqual([]);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          event: 'queue.retry_scheduled',
          messageId: '1',
          correlationId: 'corr-1',
          attempt: 1,
          delayMs: 50,
        }),
      );
    });

    it('delivers in publish order, one message at a time', async () => {
      // Arrange
      const { sut } = makeSut();
      const handled: string[] = [];
      let inHandler = 0;
      let maxInHandler = 0;
      sut.consume(async (message) => {
        inHandler += 1;
        maxInHandler = Math.max(maxInHandler, inHandler);
        await new Promise((resolve) => setTimeout(resolve, 1));
        handled.push(message.id);
        inHandler -= 1;
      });

      // Act
      for (const id of ['1', '2', '3', '4', '5']) await sut.publish(makeMessage(id));
      await sut.close();

      // Assert
      expect(handled).toEqual(['1', '2', '3', '4', '5']);
      expect(maxInHandler).toBe(1);
    });
  });

  describe('metrics', () => {
    it('counts each retry_scheduled and the final dead_lettered of a message that always fails', async () => {
      // Arrange
      const { sut, timers, metric } = makeSut();
      sut.consume(async () => {
        throw new Error('falha');
      });

      // Act
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(timers.scheduled).toHaveLength(1));
      timers.fireAll();
      await eventually(() => expect(timers.scheduled).toHaveLength(1));
      timers.fireAll();

      // Assert
      await vi.waitFor(async () =>
        expect(await metric('queue_messages_total', { outcome: 'dead_lettered' })).toBe(1),
      );
      expect(await metric('queue_messages_total', { outcome: 'retry_scheduled' })).toBe(2);
      expect(await metric('queue_messages_total', { message_type: 'order.placed' })).toBe(3);
    });

    it('reports a message waiting for its retry in queue.depth', async () => {
      // Arrange
      const { sut, timers, metric } = makeSut();
      sut.consume(async () => {
        throw new Error('falha');
      });

      // Act
      await sut.publish(makeMessage('1'));
      await eventually(() => expect(timers.scheduled).toHaveLength(1));

      // Assert
      expect(await metric('queue_depth', { state: 'waiting_retry' })).toBe(1);
      expect(await metric('queue_depth', { state: 'ready' })).toBe(0);
    });
  });
});
