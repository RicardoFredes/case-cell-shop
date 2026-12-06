/** A message as it travels through the queue; the consumer validates `payload` with the event's schema. */
export type QueueMessage = {
  /** The event id: consumers deduplicate by it. */
  id: string;
  type: string;
  payload: unknown;
  correlationId: string;
};

export type MessageHandler = (message: QueueMessage) => Promise<void>;

/**
 * At-least-once queue: a message may be delivered more than once, so handlers must be idempotent. Async so
 * a broker (RabbitMQ) fits without changing callers.
 */
export interface Queue {
  publish(message: QueueMessage): Promise<void>;
  /** One consumer per queue; a message is acknowledged when the handler resolves. */
  consume(handler: MessageHandler): void;
  /** Stops accepting messages and waits for the consumer to finish the ones already queued. */
  close(): Promise<void>;
}
