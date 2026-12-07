import { setImmediate } from 'node:timers/promises';
import {
  type Counter,
  context,
  type Histogram,
  type Meter,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import fastq, { type queueAsPromised } from 'fastq';
import type { Logger } from '@/infra/telemetry/logger.js';
import { backoffDelayMs } from '@/shared/async/backoff.js';
import { DURATION_SECONDS_BUCKETS } from '@/shared/observability/buckets.js';
import { ALERTABLE_LOG_EVENTS } from '@/shared/observability/log-events.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { recordError } from '@/shared/observability/with-span.js';
import type { DeadLetterReason, DeadLetterStore } from './dead-letter.js';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler, Queue, QueueMessage, RetryPolicy } from './queue.js';

type Delivery = { message: QueueMessage; attempt: number };

/** `queue.messages` outcome: what a delivery ended in. */
type DeliveryOutcome = 'processed' | 'retry_scheduled' | 'dead_lettered';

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
  private readonly logger: Logger;
  private readonly retry: RetryPolicy;
  private readonly deadLetters: DeadLetterStore;
  private readonly random: () => number;
  private readonly setTimer: SetTimer;
  private readonly tracer: Tracer;
  private readonly messages: Counter;
  private readonly duration: Histogram;
  /** Failed deliveries waiting for their retry, with the error that made them fail. */
  private readonly waiting = new Map<Delivery, { timer: Timer; err: unknown }>();
  private handler: MessageHandler | undefined;
  private closed = false;

  constructor({
    logger,
    retry,
    deadLetters,
    random = Math.random,
    setTimer = defaultSetTimer,
    meter = noopMeter,
    tracer = noopTracer,
  }: MemoryQueueDeps) {
    this.logger = logger;
    this.retry = retry;
    this.deadLetters = deadLetters;
    this.random = random;
    this.setTimer = setTimer;
    this.tracer = tracer;
    this.messages = meter.createCounter('queue.messages', {
      description: 'Deliveries da queue por desfecho',
    });
    this.duration = meter.createHistogram('queue.message.duration', {
      description: 'Duração do handler por delivery',
      unit: 's',
      advice: { explicitBucketBoundaries: DURATION_SECONDS_BUCKETS },
    });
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
        this.messages.add(1, { 'message.type': delivery.message.type, outcome: 'dead_lettered' });
        return this.deadLetter(delivery, 'shutdown', err);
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
    const { message, attempt } = delivery;
    // Child of the request that caused the message, not of whatever ran before it in this process.
    const parent = propagation.extract(ROOT_CONTEXT, message.traceContext ?? {});
    const span = this.tracer.startSpan(
      `queue.process ${message.type}`,
      {
        kind: SpanKind.CONSUMER,
        attributes: { 'messaging.message.id': message.id, 'message.type': message.type, attempt },
      },
      parent,
    );
    const startedAt = performance.now();
    let outcome: DeliveryOutcome = 'processed';
    try {
      await context.with(trace.setSpan(parent, span), () => this.handler?.(message, { attempt }));
    } catch (err) {
      recordError(span, err);
      outcome = await this.handleFailure(delivery, err);
    } finally {
      const attributes = { 'message.type': message.type, outcome };
      this.duration.record((performance.now() - startedAt) / 1000, attributes);
      this.messages.add(1, attributes);
      span.setAttribute('outcome', outcome);
      span.end();
    }
  }

  private async handleFailure(delivery: Delivery, err: unknown): Promise<DeliveryOutcome> {
    if (err instanceof NonRetryableMessageError) await this.deadLetter(delivery, 'non_retryable', err);
    else if (delivery.attempt >= this.retry.maxAttempts) await this.deadLetter(delivery, 'max_attempts', err);
    else if (this.closed) await this.deadLetter(delivery, 'shutdown', err);
    else {
      this.scheduleRetry(delivery, err);
      return 'retry_scheduled';
    }
    return 'dead_lettered';
  }

  private scheduleRetry(delivery: Delivery, err: unknown): void {
    const { message, attempt } = delivery;
    const delayMs = backoffDelayMs(attempt, {
      baseMs: this.retry.baseDelayMs,
      maxMs: this.retry.maxDelayMs,
      random: this.random,
    });
    // Queue logs run outside the handler's request context: the correlation id goes in explicitly.
    this.logger.warn(
      {
        event: 'queue.retry_scheduled',
        messageId: message.id,
        type: message.type,
        correlationId: message.correlationId,
        attempt,
        delayMs,
        err,
      },
      'falha ao processar mensagem; retry agendado',
    );
    const timer = this.setTimer(() => {
      this.waiting.delete(delivery);
      void this.queue.push({ message, attempt: attempt + 1 });
    }, delayMs);
    this.waiting.set(delivery, { timer, err });
  }

  private async deadLetter(delivery: Delivery, reason: DeadLetterReason, err: unknown): Promise<void> {
    const { message, attempt } = delivery;
    const lastError = err instanceof Error ? err.message : String(err);
    try {
      await this.deadLetters.save({ message, attempts: attempt, reason, lastError });
      this.logger.error(
        {
          event: ALERTABLE_LOG_EVENTS.deadLettered,
          messageId: message.id,
          type: message.type,
          correlationId: message.correlationId,
          attempts: attempt,
          reason,
          err,
        },
        'mensagem enviada para a DLQ',
      );
    } catch (saveErr) {
      // Last resort: the whole message goes to the log so it can still be recovered by hand.
      this.logger.fatal(
        {
          event: ALERTABLE_LOG_EVENTS.deadLetterFailed,
          message,
          attempts: attempt,
          reason,
          lastError,
          err: saveErr,
        },
        'falha ao gravar mensagem na DLQ; mensagem só no log',
      );
    }
  }
}
