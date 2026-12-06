import type { Context } from 'hono';
import { getRequestContext } from '../context/request-context.js';
import type { PaginationMeta } from '../schemas/envelope.schema.js';

type PaginationInput = { page: number; limit: number; totalItems: number };

/** Calcula os metadados de paginação; lista vazia tem zero páginas. */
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

/** Respostas de sucesso no envelope padrão do contrato (prompt 03). */
export const HttpResponse = {
  ok<T extends object>(c: Context, data: T) {
    return c.json({ data, meta: requestMeta() }, 200);
  },

  created<T extends object>(c: Context, data: T) {
    return c.json({ data, meta: requestMeta() }, 201);
  },

  /** Processamento assíncrono: `Location` aponta para onde acompanhar o resultado. */
  accepted<T extends object>(c: Context, data: T, location: string) {
    c.header('Location', location);
    return c.json({ data, meta: requestMeta() }, 202);
  },

  paginated<T>(c: Context, { items, ...pagination }: PaginationInput & { items: T[] }) {
    return c.json(
      { data: { items }, meta: { ...requestMeta(), pagination: buildPaginationMeta(pagination) } },
      200,
    );
  },

  noContent(c: Context) {
    return c.body(null, 204);
  },
};
