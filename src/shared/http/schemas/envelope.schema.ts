import { z } from '@hono/zod-openapi';

/** Query de listagem: `?page=1&limit=20`, com coerção de string para número. */
export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1).openapi({ example: 1 }),
  limit: z.coerce.number().int().min(1).max(100).default(20).openapi({ example: 20 }),
});

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const PaginationMetaSchema = z
  .object({
    page: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 20 }),
    totalItems: z.number().int().openapi({ example: 142 }),
    totalPages: z.number().int().openapi({ example: 8 }),
    hasNextPage: z.boolean().openapi({ example: true }),
    hasPreviousPage: z.boolean().openapi({ example: false }),
  })
  .openapi('PaginationMeta');

export type PaginationMeta = z.infer<typeof PaginationMetaSchema>;

const RequestMetaSchema = z.object({
  requestId: z.string().openapi({ example: '0f8e5c0e-4b6a-4a8e-9c1d-2f3e4a5b6c7d' }),
});

/** `{ data, meta }` para recurso único (200, 201, 202). `data` é sempre objeto. */
export function createSingleResponseSchema<T extends z.ZodObject>(dataSchema: T) {
  return z.object({ data: dataSchema, meta: RequestMetaSchema });
}

/** `{ data: { items }, meta: { requestId, pagination } }` para listagens paginadas. */
export function createPaginatedResponseSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({
    data: z.object({ items: z.array(itemSchema) }),
    meta: RequestMetaSchema.extend({ pagination: PaginationMetaSchema }),
  });
}
