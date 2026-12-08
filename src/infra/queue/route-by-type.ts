import type { Logger } from '@/infra/telemetry/logger.js';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler } from './queue.js';

/**
 * One consumer for a queue that carries more than one message type: hands each message to the handler of
 * its `type`. A type nobody handles goes to the DLQ instead of being dropped, since a retry cannot make a
 * handler appear.
 */
export function routeByType(
  handlers: Readonly<Record<string, MessageHandler>>,
  logger: Logger,
): MessageHandler {
  return (message, delivery) => {
    const handler = Object.hasOwn(handlers, message.type) ? handlers[message.type] : undefined;
    if (!handler) {
      logger.error(
        { event: 'queue.unknown_message_type', type: message.type, messageId: message.id },
        'mensagem de tipo sem handler; vai para a DLQ',
      );
      return Promise.reject(new NonRetryableMessageError('unknown_message_type'));
    }
    return handler(message, delivery);
  };
}
