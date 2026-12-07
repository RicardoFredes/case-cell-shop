import type { Meter, Tracer } from '@opentelemetry/api';
import {
  type AsyncMessage,
  Connection,
  type Consumer,
  ConsumerStatus,
  type Envelope,
  type Publisher,
} from 'rabbitmq-client';
import type { Logger } from '@/infra/telemetry/logger.js';
import { withTimeout } from '@/shared/async/with-timeout.js';
import type { DeadLetterStore } from './dead-letter.js';
import { type Delivery, DeliveryProcessor } from './delivery.js';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler, Queue, QueueMessage, RetryPolicy } from './queue.js';

export const DEFAULT_TOPOLOGY_PREFIX = 'case-cell-shop';

const ATTEMPT_HEADER = 'x-attempt';
const TRACE_CONTEXT_HEADER = 'x-trace-context';

/** Names of everything the queue declares on the broker; `prefix` keeps test runs apart. */
export function rabbitTopology(prefix: string = DEFAULT_TOPOLOGY_PREFIX) {
  return {
    exchange: `${prefix}.events`,
    deadLetterExchange: `${prefix}.events.dlx`,
    queue: `${prefix}.worker`,
    parkingQueue: `${prefix}.worker.parking`,
    /** Where a message waits before delivery `attempt + 1`. */
    retryQueue: (attempt: number) => `${prefix}.worker.retry.${attempt}`,
  };
}

export type RabbitQueueDeps = {
  url: string;
  logger: Logger;
  retry: RetryPolicy;
  deadLetters: DeadLetterStore;
  /** Unacknowledged messages per consumer, and handlers running at once. */
  prefetch: number;
  connectTimeoutMs: number;
  /** Deadline to move a failed message to its wait queue. */
  publishTimeoutMs: number;
  /** Redeliveries without an ack (crashes, requeues) before the broker parks the message. */
  deliveryLimit: number;
  topologyPrefix?: string;
  /** Uniform in [0, 1), for the backoff jitter. */
  random?: () => number;
  meter?: Meter;
  tracer?: Tracer;
};

/**
 * Queue on RabbitMQ. A message leaves the broker only when acknowledged, and it is acknowledged only once
 * its outcome is safe: handled, moved to a wait queue (publisher confirm), or saved in the DLQ. A crash at
 * any point becomes a redelivery, never a loss; the handler must be idempotent.
 */
export class RabbitQueue implements Queue {
  readonly driver = 'rabbitmq' as const;
  private readonly deps: RabbitQueueDeps;
  private readonly names: ReturnType<typeof rabbitTopology>;
  private readonly processor: DeliveryProcessor;
  private readonly connection: Connection;
  private readonly publisher: Publisher;
  private consumer: Consumer | undefined;
  private closed = false;

  constructor(deps: RabbitQueueDeps) {
    const { url, logger, retry, deadLetters, random, meter, tracer, connectTimeoutMs } = deps;
    this.deps = deps;
    this.names = rabbitTopology(deps.topologyPrefix);
    this.processor = new DeliveryProcessor({ logger, retry, deadLetters, random, meter, tracer });
    // Connects in the background and reconnects with backoff: the boot never waits for the broker.
    this.connection = new Connection({
      url,
      connectionTimeout: connectTimeoutMs,
      connectionName: this.names.queue,
    });
    this.connection.on('connection', () => {
      logger.info({ event: 'queue.connected', driver: this.driver }, 'conectado ao RabbitMQ');
    });
    this.connection.on('error', (err) => {
      logger.error(
        { event: 'queue.connection_lost', driver: this.driver, err },
        'falha na conexão com o RabbitMQ',
      );
    });
    // Declaring the topology before the first publish guarantees every message a route: the main queue
    // takes every routing key.
    this.publisher = this.connection.createPublisher({ confirm: true, ...this.topology() });
  }

  /** Whether the broker is reachable right now; reconnection goes on in the background either way. */
  connected(): boolean {
    return this.connection.ready;
  }

  async publish(message: QueueMessage): Promise<void> {
    if (this.closed) throw new Error('fila fechada: publish depois do close');
    await this.publisher.send(
      { ...this.envelopeOf(message, 1), exchange: this.names.exchange, routingKey: message.type },
      this.bodyOf(message),
    );
  }

  consume(handler: MessageHandler): void {
    if (this.consumer) throw new Error('a fila já tem um consumidor');
    const { prefetch, logger } = this.deps;
    const { mainQueue, exchanges, queueBindings } = this.topology();
    // Only the main queue and its binding: the publisher declares the wait and parking queues before any
    // retry it publishes. A message dropped before the parking queue exists stays in the main queue, which
    // dead-letters at least once.
    this.consumer = this.connection.createConsumer(
      {
        queue: this.names.queue,
        queueOptions: mainQueue,
        qos: { prefetchCount: prefetch },
        concurrency: prefetch,
        exchanges,
        queueBindings: queueBindings.filter(({ queue }) => queue === this.names.queue),
      },
      (msg) => this.onMessage(msg, handler),
    );
    this.consumer.on('error', (err) => {
      logger.error({ event: 'queue.consumer_failed', err }, 'falha no consumer do RabbitMQ');
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    // Stops taking messages and waits for the handlers in progress. Messages in wait queues stay on the
    // broker, so nothing goes to the DLQ for the shutdown.
    await this.consumer?.close();
    await this.publisher.close();
    await this.connection.close();
  }

  private async onMessage(msg: AsyncMessage, handler: MessageHandler): Promise<ConsumerStatus> {
    const delivery = this.deliveryOf(msg);
    try {
      const result = await this.processor.process(delivery.ok ? delivery : { ...delivery, attempt: 1 }, {
        handler: delivery.ok ? handler : () => Promise.reject(delivery.error),
        scheduleRetry: (failed, delayMs) => this.publishRetry(failed, delayMs),
      });
      // Not even the DLQ kept it: rejected without requeue, the broker parks it instead of losing it.
      if (result.outcome === 'dead_lettered' && !result.saved) return ConsumerStatus.DROP;
      return ConsumerStatus.ACK;
    } catch (err) {
      // The wait queue did not confirm: the broker delivers the message again with the same attempt.
      // REQUEUE counts toward the delivery limit, so a broker that never confirms cannot loop forever.
      this.deps.logger.error(
        {
          event: 'queue.retry_failed',
          messageId: delivery.message.id,
          type: delivery.message.type,
          correlationId: delivery.message.correlationId,
          err,
        },
        'falha ao agendar o retry; mensagem devolvida à fila',
      );
      return ConsumerStatus.REQUEUE;
    }
  }

  private async publishRetry({ message, attempt }: Delivery, delayMs: number): Promise<void> {
    await withTimeout(
      () =>
        this.publisher.send(
          {
            ...this.envelopeOf(message, attempt + 1),
            routingKey: this.names.retryQueue(attempt),
            expiration: String(Math.round(delayMs)),
          },
          this.bodyOf(message),
        ),
      { ms: this.deps.publishTimeoutMs, operation: 'queue.retry_publish' },
    );
  }

  private envelopeOf(message: QueueMessage, attempt: number): Envelope {
    return {
      durable: true,
      contentType: 'application/json',
      messageId: message.id,
      correlationId: message.correlationId,
      type: message.type,
      headers: {
        [ATTEMPT_HEADER]: attempt,
        ...(message.traceContext && { [TRACE_CONTEXT_HEADER]: message.traceContext }),
      },
    };
  }

  /** Serialized here, so the library never guesses the content type from the payload's JS type. */
  private bodyOf(message: QueueMessage): Buffer {
    return Buffer.from(JSON.stringify(message.payload ?? null));
  }

  private deliveryOf(
    msg: AsyncMessage,
  ): (Delivery & { ok: true }) | (Delivery & { ok: false; error: Error }) {
    const attempt = Number(msg.headers?.[ATTEMPT_HEADER] ?? 1);
    const traceContext = msg.headers?.[TRACE_CONTEXT_HEADER];
    const base = {
      id: msg.messageId ?? '',
      type: msg.type ?? msg.routingKey,
      correlationId: msg.correlationId ?? '',
      ...(traceContext && { traceContext: traceContext as Record<string, string> }),
    };
    try {
      return { ok: true, attempt, message: { ...base, payload: JSON.parse(msg.rawBody.toString('utf8')) } };
    } catch (err) {
      return {
        ok: false,
        attempt,
        message: { ...base, payload: msg.rawBody.toString('utf8') },
        error: new NonRetryableMessageError('payload não é JSON', { cause: err }),
      };
    }
  }

  /**
   * Main queue first. Quorum queues: replicated, with a delivery limit, and with at-least-once
   * dead-lettering, which the default (at-most-once) is not: a message that expires or passes the limit
   * would vanish if the target did not take it.
   */
  private topology() {
    const { names } = this;
    const quorum = { 'x-queue-type': 'quorum' } as const;
    const atLeastOnce = {
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
    } as const;
    const waitQueues = Array.from({ length: Math.max(this.deps.retry.maxAttempts - 1, 0) }, (_, i) => ({
      queue: names.retryQueue(i + 1),
      durable: true,
      // No consumer: an expired message goes straight back to the main queue.
      arguments: {
        ...quorum,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': names.queue,
        ...atLeastOnce,
      },
    }));
    const mainQueue = {
      queue: names.queue,
      durable: true,
      arguments: {
        ...quorum,
        'x-delivery-limit': this.deps.deliveryLimit,
        'x-dead-letter-exchange': names.deadLetterExchange,
        ...atLeastOnce,
      },
    };
    return {
      mainQueue,
      exchanges: [
        { exchange: names.exchange, type: 'topic' as const, durable: true },
        { exchange: names.deadLetterExchange, type: 'fanout' as const, durable: true },
      ],
      queues: [mainQueue, ...waitQueues, { queue: names.parkingQueue, durable: true, arguments: quorum }],
      queueBindings: [
        { exchange: names.exchange, queue: names.queue, routingKey: '#' },
        { exchange: names.deadLetterExchange, queue: names.parkingQueue, routingKey: '' },
      ],
    };
  }
}
