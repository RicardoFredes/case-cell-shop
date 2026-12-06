import type { z } from 'zod';
import {
  createPaginatedResponseSchema,
  createSingleResponseSchema,
} from '@/shared/http/schemas/envelope.schema.js';
import { PROBLEM_CONTENT_TYPE, ProblemDetailsSchema } from '@/shared/http/schemas/problem-details.schema.js';

// Reusable `createRoute` responses, so each route contract declares only status and description.

const RETRY_AFTER_HEADER = {
  description: 'Segundos até tentar de novo',
  schema: { type: 'integer' as const },
};

type HeaderSpec = { description: string; schema: { type: 'integer' | 'string' } };

/**
 * `200` listing in the paginated envelope (`data.items` + `meta.pagination`); `meta` adds route-specific
 * fields and `headers` documents response headers.
 */
export function paginatedResponse<T extends z.ZodType>(
  itemSchema: T,
  description: string,
  { meta = {}, headers }: { meta?: z.ZodRawShape; headers?: Record<string, HeaderSpec> } = {},
) {
  return {
    description,
    ...(headers && { headers }),
    content: { 'application/json': { schema: createPaginatedResponseSchema(itemSchema, meta) } },
  };
}

/** `200` with a single resource in the standard envelope (`data` + `meta`). */
export function okResponse<T extends z.ZodObject>(dataSchema: T, description: string) {
  return {
    description,
    content: { 'application/json': { schema: createSingleResponseSchema(dataSchema) } },
  };
}

/** `202` for async processing (`data` + `meta`), with `Location` pointing to where to follow it. */
export function acceptedResponse<T extends z.ZodObject>(dataSchema: T, description: string) {
  return {
    description,
    headers: {
      Location: { description: 'Onde acompanhar o processamento', schema: { type: 'string' as const } },
    },
    content: { 'application/json': { schema: createSingleResponseSchema(dataSchema) } },
  };
}

/** Problem Details error (RFC 9457); `retryAfter` declares the `Retry-After` header (e.g. `503`). */
export function problemResponse(description: string, { retryAfter = false } = {}) {
  return {
    description,
    content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemDetailsSchema } },
    ...(retryAfter && { headers: { 'Retry-After': RETRY_AFTER_HEADER } }),
  };
}
