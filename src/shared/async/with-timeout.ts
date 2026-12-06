/** The operation did not finish in time. It does not mean it failed: the side effect may have happened. */
export class TimeoutError extends Error {
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(`${operation} excedeu o timeout de ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

type TimeoutOptions = {
  ms: number;
  /** Operation name for logs and errors (e.g. `db.ping`, `erp.createInvoice`). */
  operation: string;
};

/**
 * On timeout, rejects with `TimeoutError` and aborts the `AbortSignal` handed to `fn`, so the operation
 * can cancel in-flight I/O.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  { ms, operation }: TimeoutOptions,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new TimeoutError(operation, ms);
      controller.abort(error);
      reject(error);
    }, ms);
  });

  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
