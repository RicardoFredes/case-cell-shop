/** A operação não terminou no prazo. Não significa que falhou: o efeito pode ter acontecido. */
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
  /** Nome da operação para logs e erros (ex.: `db.ping`, `erp.createInvoice`). */
  operation: string;
};

/**
 * Executa `fn` com prazo. No timeout, rejeita com `TimeoutError` e aborta o `AbortSignal` entregue a
 * `fn`, para que a operação possa cancelar o I/O em andamento.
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
