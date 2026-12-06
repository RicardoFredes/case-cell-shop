import { STATUS_CODES } from 'node:http';

/** Erro de um campo da requisição (caminho com pontos, ex.: `items.0.quantity`). */
export type FieldError = { field: string; message: string };

const PROBLEM_TYPE_PREFIX = 'tag:casecellshop.dev,2026:problem:';

type AppErrorOptions = {
  /** Código estável e legível por máquina (ex.: `OUT_OF_STOCK`). Também define o `type` do problema. */
  code: string;
  /** Status HTTP sugerido para a borda; o domínio não conhece HTTP, só esta dica numérica. */
  status: number;
  /** Rótulo fixo do tipo, em inglês. Padrão: a frase do status HTTP. */
  title?: string;
  /** Erros por campo (só validação). */
  errors?: FieldError[];
  /** Quando vale tentar de novo (ex.: dependência fora do ar). A borda HTTP vira o header `Retry-After`. */
  retryAfterSeconds?: number;
  cause?: unknown;
};

/**
 * Erro esperado da aplicação. Vira Problem Details com `type` próprio (tag URI derivada do `code`),
 * `title` fixo e a mensagem como `detail`.
 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly errors: FieldError[] | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(detail: string, options: AppErrorOptions) {
    super(detail, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.status = options.status;
    this.title = options.title ?? STATUS_CODES[options.status] ?? 'Error';
    this.errors = options.errors;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  /** Ex.: `OUT_OF_STOCK` → `tag:casecellshop.dev,2026:problem:out-of-stock`. */
  get type(): string {
    return PROBLEM_TYPE_PREFIX + this.code.toLowerCase().replaceAll('_', '-');
  }
}

type DomainErrorOptions = { code?: string; title?: string };

export class NotFoundError extends AppError {
  constructor(detail = 'Recurso não encontrado', { code = 'NOT_FOUND', title }: DomainErrorOptions = {}) {
    super(detail, { code, status: 404, title });
  }
}

export class ConflictError extends AppError {
  constructor(
    detail = 'Conflito com o estado atual do recurso',
    { code = 'CONFLICT', title }: DomainErrorOptions = {},
  ) {
    super(detail, { code, status: 409, title });
  }
}

export class ValidationError extends AppError {
  constructor(detail = 'Um ou mais campos são inválidos.', errors?: FieldError[]) {
    super(detail, { code: 'VALIDATION_ERROR', status: 422, title: 'Validation Error', errors });
  }
}

export class UnauthorizedError extends AppError {
  constructor(detail = 'Não autenticado') {
    super(detail, { code: 'UNAUTHORIZED', status: 401 });
  }
}
