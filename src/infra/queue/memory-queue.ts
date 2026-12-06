import { setImmediate } from 'node:timers/promises';
import fastq, { type queueAsPromised } from 'fastq';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { MessageHandler, Queue, QueueMessage } from './queue.js';

/**
 * In-process queue over `fastq`: delivers in publish order, one message at a time. Messages live only in
 * memory, so a crash loses the ones not yet handled; the outbox stays the source of truth for what was
 * published.
 */
export class MemoryQueue implements Queue {
  private readonly queue: queueAsPromised<QueueMessage, void>;
  private handler: MessageHandler | undefined;
  private closed = false;

  constructor(private readonly logger: Logger) {
    this.queue = fastq.promise((message: QueueMessage) => this.deliver(message), 1);
    // Paused until a consumer exists: earlier messages wait instead of being dropped.
    this.queue.pause();
  }

  async publish(message: QueueMessage): Promise<void> {
    if (this.closed) throw new Error('fila fechada: publish depois do close');
    // The publisher is acknowledged once the message is queued, not when it is handled. `deliver` never
    // rejects, so the returned promise is safe to ignore.
    void this.queue.push(message);
  }

  consume(handler: MessageHandler): void {
    if (this.handler) throw new Error('a fila já tem um consumidor');
    this.handler = handler;
    this.queue.resume();
  }

  async close(): Promise<void> {
    this.closed = true;
    // Without a consumer nothing would ever drain the queued messages.
    if (!this.handler || this.queue.idle()) return;
    await this.queue.drained();
  }

  private async deliver(message: QueueMessage): Promise<void> {
    // fastq calls the worker synchronously inside `push`: yield first so the handler never runs on the
    // publisher's stack.
    await setImmediate();
    try {
      await this.handler?.(message);
    } catch (err) {
      // No retry yet: the message is dropped and the queue moves on to the next one.
      this.logger.error(
        { event: 'queue.handler_failed', messageId: message.id, type: message.type, err },
        'falha ao processar mensagem da fila; mensagem descartada',
      );
    }
  }
}
