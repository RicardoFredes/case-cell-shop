import type { Context } from 'hono';
import { getRequestContext } from '../context/request-context.js';
import type { PaginationMeta } from '../schemas/envelope.schema.js';

type PaginationInput = { page: number; limit: number; totalItems: number };

/** An empty list has zero pages. */
export function buildPaginationMeta({ page, limit, totalItems }: PaginationInput): PaginationMeta {
  const totalPages = Math.ceil(totalItems / limit);
  return {
    page,
    limit,
    totalItems,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

function requestMeta() {
  const context = getRequestContext();
  if (!context) throw new Error('HttpResponse usado fora de uma requisição (sem contexto)');
  return { requestId: context.requestId };
}

/** Success responses in the contract's standard envelope. */
export const HttpResponse = {
  ok<T extends object>(c: Context, data: T) {
    return c.json({ data, meta: requestMeta() }, 200);
  },

  created<T extends object>(c: Context, data: T) {
    return c.json({ data, meta: requestMeta() }, 201);
  },

  /** Async processing: `Location` points to where the result can be followed. */
  accepted<T extends object>(c: Context, data: T, location: string) {
    c.header('Location', location);
    return c.json({ data, meta: requestMeta() }, 202);
  },

  /** `extraMeta` adds route-specific fields to `meta` (declared in the route's response schema). */
  paginated<T>(
    c: Context,
    { items, ...pagination }: PaginationInput & { items: T[] },
    extraMeta: Record<string, unknown> = {},
  ) {
    return c.json(
      {
        data: { items },
        meta: { ...requestMeta(), pagination: buildPaginationMeta(pagination), ...extraMeta },
      },
      200,
    );
  },

  noContent(c: Context) {
    return c.body(null, 204);
  },
};
