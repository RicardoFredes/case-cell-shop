import { randomUUID } from 'node:crypto';
import { createTestLogger } from '@test/helpers/logger.js';
import { Connection } from 'rabbitmq-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type DeadLetter,
  type DeadLetterStore,
  type MessageHandler,
  NonRetryableMessageError,
  type QueueMessage,
  RabbitQueue,
  type RetryPolicy,
  rabbitTopology,
} from '@/infra/queue/index.js';

const RABBITMQ_URL = process.env.TEST_RABBITMQ_URL;

const RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1_000 };

const makeMessage = (overrides: Partial<QueueMessage> = {}): QueueMessage => ({
  id: randomUUID(),
  type: 'order.placed',
  payload: { orderId: randomUUID() },
  correlationId: randomUUID(),
  ...overrides,
});

/** A promise resolved from outside, to hold a handler until the test releases it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** The broker answers in milliseconds, but CI can be slow: wait for the state, never a fixed sleep. */
const eventually = (assertion: () => void | Promise<void>) =>
  vi.waitFor(assertion, { timeout: 5_000, interval: 20 });

describe.runIf(RABBITMQ_URL)('RabbitQueue', () => {
  const url = RABBITMQ_URL ?? '';
  let prefix: string;
  let admin: Connection;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    // Each test on its own exchanges and queues, so no test sees another's messages.
    prefix = `test-${randomUUID()}`;
    admin = new Connection(url);
  });

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
    const names = rabbitTopology(prefix);
    const queues = [names.queue, names.parkingQueue, ...[1, 2, 3].map(names.retryQueue)];
    await Promise.all(queues.map((queue) => admin.queueDelete({ queue })));
    await admin.exchangeDelete({ exchange: names.exchange });
    await admin.exchangeDelete({ exchange: names.deadLetterExchange });
    await admin.close();
  });

  const makeSut = ({
    retry = RETRY,
    save,
    random = () => 0.99,
  }: {
    retry?: RetryPolicy;
    save?: DeadLetterStore['save'];
    random?: () => number;
  } = {}) => {
    const { logger, lines } = createTestLogger();
    const deadLetters: DeadLetter[] = [];
    const sut = new RabbitQueue({
      url,
      logger,
      retry,
      deadLetters: {
        save:
          save ??
          (async (letter) => {
            deadLetters.push(letter);
          }),
      },
      prefetch: 5,
      connectTimeoutMs: 2_000,
      publishTimeoutMs: 2_000,
      deliveryLimit: 10,
      topologyPrefix: prefix,
      random,
    });
    closers.push(() => sut.close());
    return { sut, lines, deadLetters };
  };

  const messageCount = async (queue: string) =>
    (await admin.queueDeclare({ queue, passive: true })).messageCount;

  describe('business rules', () => {
    it('delivers attempt 2 only after the backoff delay when the handler fails', async () => {
      // Arrange
      const { sut } = makeSut();
      const deliveries: { attempt: number; at: number }[] = [];
      sut.consume(async (_message, { attempt }) => {
        deliveries.push({ attempt, at: performance.now() });
        if (attempt === 1) throw new Error('banco fora');
      });

      // Act
      await sut.publish(makeMessage());

      // Assert
      await eventually(() => expect(deliveries.map((d) => d.attempt)).toEqual([1, 2]));
      const [first, second] = deliveries;
      // random 0.99: the delay is just under the ceiling of attempt 1 (200 ms).
      expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(150);
    });

    it('saves the message in the DLQ with max_attempts and leaves no copy on the broker', async () => {
      // Arrange
      const { sut, deadLetters } = makeSut({ retry: { ...RETRY, maxAttempts: 2, baseDelayMs: 10 } });
      const message = makeMessage();
      sut.consume(async () => {
        throw new Error('banco fora');
      });

      // Act
      await sut.publish(message);

      // Assert
      await eventually(() =>
        expect(deadLetters).toEqual([
          { message, attempts: 2, reason: 'max_attempts', lastError: 'banco fora' },
        ]),
      );
      const names = rabbitTopology(prefix);
      await eventually(async () => expect(await messageCount(names.queue)).toBe(0));
      expect(await messageCount(names.parkingQueue)).toBe(0);
    });
  });

  describe('dependency failures', () => {
    it('parks the message on the broker when the DLQ cannot save it', async () => {
      // Arrange
      const { sut, lines } = makeSut({
        save: async () => {
          throw new Error('banco fora');
        },
      });
      const message = makeMessage();
      sut.consume(async () => {
        throw new NonRetryableMessageError('pedido inexistente');
      });

      // Act
      await sut.publish(message);

      // Assert
      const names = rabbitTopology(prefix);
      await eventually(async () => expect(await messageCount(names.parkingQueue)).toBe(1));
      const parked = await admin.basicGet({ queue: names.parkingQueue, noAck: true });
      expect(parked?.messageId).toBe(message.id);
      expect(lines).toContainEqual(expect.objectContaining({ event: 'queue.dead_letter_failed' }));
    });

    it('redelivers with the same attempt a message whose consumer died before the ack', async () => {
      // Arrange
      const { sut } = makeSut();
      const message = makeMessage();
      await sut.publish(message);
      const crashed = new Connection(url);
      const received = deferred();
      crashed.createConsumer({ queue: rabbitTopology(prefix).queue, queueOptions: { passive: true } }, () => {
        received.resolve();
        return new Promise(() => {});
      });
      await received.promise;
      crashed.unsafeDestroy();
      const handler = vi.fn<MessageHandler>().mockResolvedValue(undefined);

      // Act
      sut.consume(handler);

      // Assert
      await eventually(() => expect(handler).toHaveBeenCalledWith(message, { attempt: 1 }));
    });
  });

  describe('edge cases', () => {
    it('sends a payload that is not JSON straight to the DLQ as non_retryable', async () => {
      // Arrange
      const { sut, deadLetters } = makeSut();
      const handler = vi.fn<MessageHandler>().mockResolvedValue(undefined);
      sut.consume(handler);
      await sut.publish(makeMessage());
      await eventually(() => expect(handler).toHaveBeenCalledTimes(1));
      const publisher = admin.createPublisher({ confirm: true });
      closers.push(() => publisher.close());

      // Act
      await publisher.send(
        {
          exchange: rabbitTopology(prefix).exchange,
          routingKey: 'order.placed',
          contentType: 'application/json',
          messageId: 'msg-ruim',
          correlationId: 'corr-ruim',
        },
        Buffer.from('{não é json'),
      );

      // Assert
      await eventually(() =>
        expect(deadLetters).toEqual([
          expect.objectContaining({
            reason: 'non_retryable',
            attempts: 1,
            message: expect.objectContaining({ id: 'msg-ruim', payload: '{não é json' }),
          }),
        ]),
      );
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('waits for the handler in progress when closing', async () => {
      // Arrange
      const { sut } = makeSut();
      const started = deferred();
      const release = deferred();
      let finished = false;
      sut.consume(async () => {
        started.resolve();
        await release.promise;
        finished = true;
      });
      await sut.publish(makeMessage());
      await started.promise;

      // Act
      const closing = sut.close();
      release.resolve();
      await closing;

      // Assert
      expect(finished).toBe(true);
    });
  });

  describe('happy path', () => {
    it('delivers the message as published, with correlation id, trace context and attempt 1', async () => {
      // Arrange
      const { sut } = makeSut();
      const message = makeMessage({
        traceContext: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      });
      const handler = vi.fn<MessageHandler>().mockResolvedValue(undefined);
      sut.consume(handler);

      // Act
      await sut.publish(message);

      // Assert
      await eventually(() => expect(handler).toHaveBeenCalledWith(message, { attempt: 1 }));
    });

    it('splits the messages between two consumers on the same queue, each handled once', async () => {
      // Arrange
      const handled: string[] = [];
      const consumers = [makeSut(), makeSut()].map(({ sut }) => {
        const seen: string[] = [];
        sut.consume(async (message) => {
          seen.push(message.id);
          handled.push(message.id);
          // Slow enough for the other consumer to take its share.
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        return { sut, seen };
      });
      const messages = Array.from({ length: 20 }, () => makeMessage());

      // Act
      await Promise.all(messages.map((message) => consumers[0]?.sut.publish(message)));

      // Assert
      await eventually(() => expect(handled).toHaveLength(20));
      expect(new Set(handled)).toEqual(new Set(messages.map((message) => message.id)));
      expect(consumers.map(({ seen }) => seen.length > 0)).toEqual([true, true]);
    });
  });
});
