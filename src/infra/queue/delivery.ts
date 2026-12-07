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
import type { Logger } from '@/infra/telemetry/logger.js';
import { backoffDelayMs } from '@/shared/async/backoff.js';
import { DURATION_SECONDS_BUCKETS } from '@/shared/observability/buckets.js';
import { ALERTABLE_LOG_EVENTS } from '@/shared/observability/log-events.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { recordError } from '@/shared/observability/with-span.js';
import type { DeadLetterReason, DeadLetterStore } from './dead-letter.js';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler, QueueMessage, RetryPolicy } from './queue.js';

export type Delivery = { message: QueueMessage; attempt: number };

/** `queue.messages` outcome: what a delivery ended in. */
export type DeliveryOutcome = 'processed' | 'retry_scheduled' | 'dead_lettered';

/**
 * What the delivery ended in. `saved: false` means not even the DLQ kept the message: only the
 * `queue.dead_letter_failed` log has it, unless the queue keeps it somewhere else.
 */
export type DeliveryResult =
  | { outcome: 'processed' | 'retry_scheduled' }
  | { outcome: 'dead_lettered'; saved: boolean };

export type ProcessOptions = {
  handler: MessageHandler;
  /**
   * Makes the queue deliver the message again after `delayMs`; `err` is why this delivery failed. A rejection
   * propagates to the caller.
   */
  scheduleRetry: (delivery: Delivery, delayMs: number, err: unknown) => Promise<void> | void;
  /** True once the queue is closing and cannot wait for a retry: the message goes to the DLQ instead. */
  closing?: boolean;
};

export type DeliveryProcessorDeps = {
  logger: Logger;
  retry: RetryPolicy;
  deadLetters: DeadLetterStore;
  /** Uniform in [0, 1), for the backoff jitter. */
  random?: () => number;
  meter?: Meter;
  tracer?: Tracer;
};

/**
 * What every queue does with one delivery, whatever carries it: runs the handler inside a span that
 * continues the producer's trace, measures it, and on failure decides between a retry with backoff and the
 * DLQ. The queue only says how a retry is scheduled and how a message is acknowledged.
 */
export class DeliveryProcessor {
  private readonly logger: Logger;
  private readonly retry: RetryPolicy;
  private readonly deadLetters: DeadLetterStore;
  private readonly random: () => number;
  private readonly tracer: Tracer;
  private readonly messages: Counter;
  private readonly duration: Histogram;

  constructor({
    logger,
    retry,
    deadLetters,
    random = Math.random,
    meter = noopMeter,
    tracer = noopTracer,
  }: DeliveryProcessorDeps) {
    this.logger = logger;
    this.retry = retry;
    this.deadLetters = deadLetters;
    this.random = random;
    this.tracer = tracer;
    this.messages = meter.createCounter('queue.messages', {
      description: 'Deliveries da queue por desfecho',
    });
    this.duration = meter.createHistogram('queue.message.duration', {
      description: 'Duração do handler por delivery',
      unit: 's',
      advice: { explicitBucketBoundaries: DURATION_SECONDS_BUCKETS },
    });
  }

  /**
   * Resolves once the outcome is safe: handled, retry scheduled, or dead-lettered (or logged as lost).
   * Rejects only when `scheduleRetry` rejects; the queue must then deliver the message again itself.
   */
  async process(delivery: Delivery, { handler, scheduleRetry, closing = false }: ProcessOptions) {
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
    let result: DeliveryResult | undefined;
    try {
      await context.with(trace.setSpan(parent, span), () => handler(message, { attempt }));
      result = { outcome: 'processed' };
    } catch (err) {
      recordError(span, err);
      result = await this.handleFailure(delivery, err, scheduleRetry, closing);
    } finally {
      // No outcome when scheduling the retry failed: the queue delivers the message again, and that
      // delivery is the one counted.
      if (result) {
        const attributes = { 'message.type': message.type, outcome: result.outcome };
        this.duration.record((performance.now() - startedAt) / 1000, attributes);
        this.messages.add(1, attributes);
        span.setAttribute('outcome', result.outcome);
      }
      span.end();
    }
    return result;
  }

  /** For a message the queue gives up on outside a delivery (e.g. a retry still waiting at shutdown). */
  async abandon(delivery: Delivery, reason: DeadLetterReason, err: unknown): Promise<boolean> {
    this.messages.add(1, { 'message.type': delivery.message.type, outcome: 'dead_lettered' });
    return this.deadLetter(delivery, reason, err);
  }

  private async handleFailure(
    delivery: Delivery,
    err: unknown,
    scheduleRetry: ProcessOptions['scheduleRetry'],
    closing: boolean,
  ): Promise<DeliveryResult> {
    const reason = this.deadLetterReason(delivery, err, closing);
    if (reason) return { outcome: 'dead_lettered', saved: await this.deadLetter(delivery, reason, err) };

    const { message, attempt } = delivery;
    const delayMs = backoffDelayMs(attempt, {
      baseMs: this.retry.baseDelayMs,
      maxMs: this.retry.maxDelayMs,
      random: this.random,
    });
    await scheduleRetry(delivery, delayMs, err);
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
    return { outcome: 'retry_scheduled' };
  }

  private deadLetterReason(delivery: Delivery, err: unknown, closing: boolean): DeadLetterReason | undefined {
    if (err instanceof NonRetryableMessageError) return 'non_retryable';
    if (delivery.attempt >= this.retry.maxAttempts) return 'max_attempts';
    if (closing) return 'shutdown';
    return undefined;
  }

  /** Resolves `false` when not even the store kept the message. */
  private async deadLetter(delivery: Delivery, reason: DeadLetterReason, err: unknown): Promise<boolean> {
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
      return true;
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
      return false;
    }
  }
}
