import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it } from 'vitest';
import { MemoryQueue } from './memory-queue.js';
import type { QueueMessage } from './queue.js';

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

const makeSut = () => {
  const { logger, lines } = createTestLogger();
  return { sut: new MemoryQueue(logger), lines };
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
    it('logs queue.handler_failed and goes on to the next message', async () => {
      // Arrange
      const { sut, lines } = makeSut();
      const handled: string[] = [];
      sut.consume(async (message) => {
        if (message.id === '1') throw new Error('boom');
        handled.push(message.id);
      });

      // Act
      await sut.publish(makeMessage('1'));
      await sut.publish(makeMessage('2'));
      await sut.close();

      // Assert
      expect(handled).toEqual(['2']);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'queue.handler_failed', messageId: '1' }),
      );
    });
  });

  describe('edge cases', () => {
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
});
