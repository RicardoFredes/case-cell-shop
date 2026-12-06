type AppErrorOptions = {
  /** Código estável e legível por máquina (ex.: `ORDER_NOT_FOUND`). */
  code: string;
  /** Status HTTP sugerido para a borda; o domínio não conhece HTTP, só esta dica numérica. */
  status: number;
  /** Detalhes estruturados opcionais (ex.: campos inválidos). */
  details?: unknown;
  cause?: unknown;
};

/** Erro esperado da aplicação: vira Problem Details com status e código estáveis. */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown;

  constructor(message: string, options: AppErrorOptions) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.status = options.status;
    this.details = options.details;
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Recurso não encontrado', code = 'NOT_FOUND') {
    super(message, { code, status: 404 });
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Requisição inválida', details?: unknown) {
    super(message, { code: 'VALIDATION_ERROR', status: 400, details });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Não autenticado') {
    super(message, { code: 'UNAUTHORIZED', status: 401 });
  }
}
