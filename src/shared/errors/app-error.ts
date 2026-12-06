import { STATUS_CODES } from 'node:http';

/** `field` is a dotted path, e.g. `items.0.quantity`. */
export type FieldError = { field: string; message: string };

const PROBLEM_TYPE_PREFIX = 'tag:casecellshop.dev,2026:problem:';

type AppErrorOptions = {
  /** Stable machine-readable code (e.g. `OUT_OF_STOCK`). Also defines the problem `type`. */
  code: string;
  /** HTTP status suggested to the edge; the domain does not know HTTP, only this numeric hint. */
  status: number;
  /** Fixed label for the type, in English. Defaults to the HTTP status phrase. */
  title?: string;
  /** Per-field errors (validation only). */
  errors?: FieldError[];
  /** When it is worth retrying (e.g. a dependency is down). The HTTP edge turns it into the `Retry-After` header. */
  retryAfterSeconds?: number;
  /** Route-specific Problem Details extension members (RFC 9457), e.g. readiness `checks`. */
  extensions?: Record<string, unknown>;
  cause?: unknown;
};

/**
 * Expected application error. Becomes Problem Details with its own `type` (tag URI derived from `code`),
 * a fixed `title` and the message as `detail`.
 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly errors: FieldError[] | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly extensions: Record<string, unknown> | undefined;

  constructor(detail: string, options: AppErrorOptions) {
    super(detail, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.status = options.status;
    this.title = options.title ?? STATUS_CODES[options.status] ?? 'Error';
    this.errors = options.errors;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.extensions = options.extensions;
  }

  /** E.g. `OUT_OF_STOCK` → `tag:casecellshop.dev,2026:problem:out-of-stock`. */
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
