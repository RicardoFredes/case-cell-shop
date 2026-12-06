import type { z } from '@hono/zod-openapi';
import { createPaginatedResponseSchema, createSingleResponseSchema } from '../schemas/envelope.schema.js';
import { PROBLEM_CONTENT_TYPE, ProblemDetailsSchema } from '../schemas/problem-details.schema.js';

// Respostas reutilizáveis do `createRoute`: o contrato de cada rota declara só status e descrição.

const RETRY_AFTER_HEADER = {
  description: 'Segundos até tentar de novo',
  schema: { type: 'integer' as const },
};

/** `200` de listagem no envelope paginado (`data.items` + `meta.pagination`). */
export function paginatedResponse<T extends z.ZodType>(itemSchema: T, description: string) {
  return {
    description,
    content: { 'application/json': { schema: createPaginatedResponseSchema(itemSchema) } },
  };
}

/** `202` de processamento assíncrono (`data` + `meta`), com `Location` apontando onde acompanhar. */
export function acceptedResponse<T extends z.ZodObject>(dataSchema: T, description: string) {
  return {
    description,
    headers: {
      Location: { description: 'Onde acompanhar o processamento', schema: { type: 'string' as const } },
    },
    content: { 'application/json': { schema: createSingleResponseSchema(dataSchema) } },
  };
}

/** Erro em Problem Details (RFC 9457); `retryAfter` declara o header `Retry-After` (ex.: `503`). */
export function problemResponse(description: string, { retryAfter = false } = {}) {
  return {
    description,
    content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemDetailsSchema } },
    ...(retryAfter && { headers: { 'Retry-After': RETRY_AFTER_HEADER } }),
  };
}
