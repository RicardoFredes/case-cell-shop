import { setImmediate } from 'node:timers/promises';
import type { Meter, Tracer } from '@opentelemetry/api';
import fastq, { type queueAsPromised } from 'fastq';
import type { Logger } from '@/infra/telemetry/logger.js';
import { noopMeter } from '@/shared/observability/noop.js';
import type { DeadLetterStore } from './dead-letter.js';
import { type Delivery, DeliveryProcessor } from './delivery.js';
import type { MessageHandler, Queue, QueueMessage, RetryPolicy } from './queue.js';

type Timer = { cancel(): void };
/** Runs `fn` after `ms`; injected so tests decide when a retry fires. */
export type SetTimer = (fn: () => void, ms: number) => Timer;

const defaultSetTimer: SetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(timer) };
};

export type MemoryQueueDeps = {
  logger: Logger;
  retry: RetryPolicy;
  deadLetters: DeadLetterStore;
  /** Uniform in [0, 1), for the backoff jitter. */
  random?: () => number;
  setTimer?: SetTimer;
  meter?: Meter;
  tracer?: Tracer;
};

/**
 * In-process queue over `fastq`: delivers in publish order, one message at a time. A failed message waits
 * for its retry outside the queue, so it never blocks the others. Messages live only in memory, so a crash
 * loses the ones not yet handled; the outbox stays the source of truth for what was published.
 */
export class MemoryQueue implements Queue {
  private readonly queue: queueAsPromised<Delivery, void>;
  private readonly processor: DeliveryProcessor;
  private readonly setTimer: SetTimer;
  /** Failed deliveries waiting for their retry, with the error that made them fail. */
  private readonly waiting = new Map<Delivery, { timer: Timer; err: unknown }>();
  private handler: MessageHandler | undefined;
  private closed = false;

  constructor({
    logger,
    retry,
    deadLetters,
    random,
    setTimer = defaultSetTimer,
    meter = noopMeter,
    tracer,
  }: MemoryQueueDeps) {
    this.processor = new DeliveryProcessor({ logger, retry, deadLetters, random, meter, tracer });
    this.setTimer = setTimer;
    meter
      .createObservableGauge('queue.depth', { description: 'Mensagens na queue, prontas ou esperando retry' })
      .addCallback((result) => {
        result.observe(this.queue.length(), { state: 'ready' });
        result.observe(this.waiting.size, { state: 'waiting_retry' });
      });
    this.queue = fastq.promise((delivery: Delivery) => this.deliver(delivery), 1);
    // Paused until a consumer exists: earlier messages wait instead of being dropped.
    this.queue.pause();
  }

  async publish(message: QueueMessage): Promise<void> {
    if (this.closed) throw new Error('fila fechada: publish depois do close');
    // The publisher is acknowledged once the message is queued, not when it is handled. `deliver` never
    // rejects, so the returned promise is safe to ignore.
    void this.queue.push({ message, attempt: 1 });
  }

  consume(handler: MessageHandler): void {
    if (this.handler) throw new Error('a fila já tem um consumidor');
    this.handler = handler;
    this.queue.resume();
  }

  async close(): Promise<void> {
    this.closed = true;
    // A pending retry could wait longer than the shutdown allows: it goes to the DLQ now instead of being
    // lost with the process.
    const waiting = [...this.waiting];
    this.waiting.clear();
    await Promise.all(
      waiting.map(([delivery, { timer, err }]) => {
        timer.cancel();
        return this.processor.abandon(delivery, 'shutdown', err);
      }),
    );
    // Without a consumer nothing would ever drain the queued messages.
    if (!this.handler || this.queue.idle()) return;
    await this.queue.drained();
  }

  /** Never rejects: every failure ends in a scheduled retry or in the DLQ. */
  private async deliver(delivery: Delivery): Promise<void> {
    // fastq calls the worker synchronously inside `push`: yield first so the handler never runs on the
    // publisher's stack.
    await setImmediate();
    const { handler } = this;
    if (!handler) return;
    await this.processor.process(delivery, {
      handler,
      closing: this.closed,
      scheduleRetry: (failed, delayMs, err) => this.scheduleRetry(failed, delayMs, err),
    });
  }

  private scheduleRetry(delivery: Delivery, delayMs: number, err: unknown): void {
    const timer = this.setTimer(() => {
      this.waiting.delete(delivery);
      void this.queue.push({ message: delivery.message, attempt: delivery.attempt + 1 });
    }, delayMs);
    this.waiting.set(delivery, { timer, err });
  }
}
