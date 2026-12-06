/**
 * Thrown by a handler when delivering the message again cannot change the outcome (e.g. a malformed
 * payload). The queue skips the retries and sends the message straight to the DLQ.
 */
export class NonRetryableMessageError extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`mensagem sem retry: ${reason}`, options);
    this.name = 'NonRetryableMessageError';
    this.reason = reason;
  }
}
