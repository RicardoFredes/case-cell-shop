import { randomUUID } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { runWithRequestContext } from '../context/request-context.js';

export const REQUEST_ID_HEADER = 'x-request-id';
export const CORRELATION_ID_HEADER = 'x-correlation-id';

// Aceita só IDs curtos e sem caracteres de controle, para não permitir injeção em logs e headers.
const SAFE_ID = /^[\w.:-]{1,128}$/;

function readId(value: string | undefined): string | undefined {
  return value && SAFE_ID.test(value) ? value : undefined;
}

/**
 * Cria o contexto da requisição: reaproveita `x-request-id`/`x-correlation-id` válidos vindos do
 * cliente (ou gera novos), devolve ambos nos headers da resposta e os expõe via AsyncLocalStorage.
 */
export function requestContext(): MiddlewareHandler {
  return async (c, next) => {
    const requestId = readId(c.req.header(REQUEST_ID_HEADER)) ?? randomUUID();
    const correlationId = readId(c.req.header(CORRELATION_ID_HEADER)) ?? requestId;

    c.header(REQUEST_ID_HEADER, requestId);
    c.header(CORRELATION_ID_HEADER, correlationId);

    await runWithRequestContext({ requestId, correlationId }, next);
  };
}
