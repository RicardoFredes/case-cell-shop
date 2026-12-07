/** A message as it travels through the queue; the consumer validates `payload` with the event's schema. */
export type QueueMessage = {
  /** The event id: consumers deduplicate by it. */
  id: string;
  type: string;
  payload: unknown;
  correlationId: string;
  /** W3C trace context of the request that caused the message; the consumer's span continues that trace. */
  traceContext?: Record<string, string>;
};

export type DeliveryInfo = {
  /** 1 on the first delivery. */
  attempt: number;
};

export type MessageHandler = (message: QueueMessage, delivery: DeliveryInfo) => Promise<void>;

/** Delay before delivery `attempt + 1` is `backoffDelayMs(attempt, { baseMs, maxMs })`. */
export type RetryPolicy = {
  /** Deliveries before the message goes to the DLQ, the first one included. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

/**
 * At-least-once queue: a message may be delivered more than once, so handlers must be idempotent. A handler
 * that throws gets a retry with backoff up to `maxAttempts`; after that, or when it throws
 * `NonRetryableMessageError`, the message goes to the DLQ. No message is dropped silently. Async so a broker
 * (RabbitMQ) fits without changing callers.
 */
export interface Queue {
  publish(message: QueueMessage): Promise<void>;
  /** One consumer per queue; a message is acknowledged when the handler resolves. */
  consume(handler: MessageHandler): void;
  /**
   * Stops accepting messages and waits for the consumer to finish the ones it already took. A queue that keeps
   * retries in memory sends the ones still waiting to the DLQ instead of losing them; a broker keeps them.
   */
  close(): Promise<void>;
}
