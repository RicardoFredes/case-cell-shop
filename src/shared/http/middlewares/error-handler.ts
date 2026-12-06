import { STATUS_CODES } from 'node:http';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Logger } from '../../../infra/telemetry/logger.js';
import { AppError } from '../../errors/index.js';
import { getRequestContext } from '../context/request-context.js';
import { PROBLEM_CONTENT_TYPE, type ProblemDetails } from '../problem-details.js';

type ProblemInput = { status: number; code: string; detail?: string; errors?: unknown };

function problem(c: Context, input: ProblemInput): Response {
  const body: ProblemDetails = {
    type: 'about:blank',
    title: STATUS_CODES[input.status] ?? 'Error',
    status: input.status,
    detail: input.detail,
    instance: c.req.path,
    code: input.code,
    requestId: getRequestContext()?.requestId,
    errors: input.errors,
  };
  return c.body(JSON.stringify(body), input.status as ContentfulStatusCode, {
    'content-type': PROBLEM_CONTENT_TYPE,
  });
}

/** Converte qualquer erro em Problem Details; erro inesperado é logado e não vaza mensagem interna. */
export function globalErrorHandler(logger: Logger): ErrorHandler {
  return (err, c) => {
    if (err instanceof AppError) {
      return problem(c, { status: err.status, code: err.code, detail: err.message, errors: err.details });
    }
    if (err instanceof HTTPException) {
      return problem(c, { status: err.status, code: 'HTTP_ERROR', detail: err.message || undefined });
    }
    logger.error({ event: 'http.unhandled_error', err, path: c.req.path }, 'erro inesperado');
    return problem(c, { status: 500, code: 'INTERNAL_ERROR', detail: 'Erro interno inesperado' });
  };
}

export const notFoundHandler: NotFoundHandler = (c) =>
  problem(c, {
    status: 404,
    code: 'ROUTE_NOT_FOUND',
    detail: `Rota ${c.req.method} ${c.req.path} não existe`,
  });
