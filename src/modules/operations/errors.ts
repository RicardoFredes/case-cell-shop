import { AppError, ConflictError, NotFoundError } from '@/shared/errors/index.js';

/** Seconds suggested before trying to reprocess again (`Retry-After` header). */
const QUEUE_RETRY_AFTER_SECONDS = 5;

export class DeadLetterNotFoundError extends NotFoundError {
  constructor(id: string) {
    super(`Mensagem ${id} não existe na DLQ`, { code: 'DEAD_LETTER_NOT_FOUND' });
  }
}

export class DeadLetterAlreadyResolvedError extends ConflictError {
  constructor(id: string) {
    super(`Mensagem ${id} da DLQ já foi reprocessada ou descartada`, {
      code: 'DEAD_LETTER_ALREADY_RESOLVED',
    });
  }
}

/** The message could not be published again; it stays pending in the DLQ. */
export class QueueUnavailableError extends AppError {
  constructor(cause: unknown) {
    super('Não foi possível publicar a mensagem na fila agora; ela continua pendente na DLQ.', {
      code: 'QUEUE_UNAVAILABLE',
      status: 503,
      title: 'Queue Unavailable',
      retryAfterSeconds: QUEUE_RETRY_AFTER_SECONDS,
      cause,
    });
  }
}
