import { STATUS_CODES } from 'node:http';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Logger } from '@/infra/telemetry/logger.js';
import { AppError } from '@/shared/errors/index.js';
import { getRequestContext } from '@/shared/http/context/request-context.js';
import { PROBLEM_CONTENT_TYPE, type ProblemDetails } from '@/shared/http/schemas/problem-details.schema.js';

type ProblemInput = Pick<ProblemDetails, 'status' | 'code' | 'detail' | 'errors'> & {
  /** Absent for generic HTTP errors: they become `about:blank` and the default status phrase. */
  type?: string;
  title?: string;
  retryAfterSeconds?: number;
  extensions?: Record<string, unknown>;
};

function problem(c: Context, input: ProblemInput): Response {
  const context = getRequestContext();
  // Extensions come first so they can never overwrite a standard member.
  const body: ProblemDetails = {
    ...input.extensions,
    type: input.type ?? 'about:blank',
    title: input.title ?? STATUS_CODES[input.status] ?? 'Error',
    status: input.status,
    detail: input.detail,
    instance: c.req.path,
    code: input.code,
    requestId: context?.requestId,
    correlationId: context?.correlationId,
    errors: input.errors,
  };
  const headers: Record<string, string> = { 'content-type': PROBLEM_CONTENT_TYPE };
  if (input.retryAfterSeconds !== undefined) headers['retry-after'] = String(input.retryAfterSeconds);
  return c.body(JSON.stringify(body), input.status as ContentfulStatusCode, headers);
}

// Hono's validator signals an unparseable JSON body only through this message (HTTPException 400).
const MALFORMED_JSON_MESSAGE = 'Malformed JSON';

/** Turns any error into Problem Details; an unexpected error is logged and never leaks its internal message. */
export function globalErrorHandler(logger: Logger): ErrorHandler {
  return (err, c) => {
    if (err instanceof AppError) {
      return problem(c, {
        type: err.type,
        title: err.title,
        status: err.status,
        code: err.code,
        detail: err.message,
        errors: err.errors,
        retryAfterSeconds: err.retryAfterSeconds,
        extensions: err.extensions,
      });
    }
    if (err instanceof HTTPException) {
      const malformedJson = err.status === 400 && err.message.startsWith(MALFORMED_JSON_MESSAGE);
      return problem(c, {
        status: err.status,
        code: malformedJson ? 'MALFORMED_JSON' : 'HTTP_ERROR',
        detail: malformedJson ? 'O corpo da requisição não é um JSON válido.' : err.message || undefined,
      });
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
