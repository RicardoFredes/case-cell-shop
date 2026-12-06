import { z } from 'zod';

/** `?page=1&limit=20`, coerced from string to number. */
export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1).meta({ example: 1 }),
  limit: z.coerce.number().int().min(1).max(100).default(20).meta({ example: 20 }),
});

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const PaginationMetaSchema = z
  .object({
    page: z.number().int().meta({ example: 1 }),
    limit: z.number().int().meta({ example: 20 }),
    totalItems: z.number().int().meta({ example: 142 }),
    totalPages: z.number().int().meta({ example: 8 }),
    hasNextPage: z.boolean().meta({ example: true }),
    hasPreviousPage: z.boolean().meta({ example: false }),
  })
  .meta({ id: 'PaginationMeta' });

export type PaginationMeta = z.infer<typeof PaginationMetaSchema>;

const RequestMetaSchema = z.object({
  requestId: z.string().meta({ example: '0f8e5c0e-4b6a-4a8e-9c1d-2f3e4a5b6c7d' }),
});

/** `{ data, meta }` for a single resource (200, 201, 202). `data` is always an object. */
export function createSingleResponseSchema<T extends z.ZodObject>(dataSchema: T) {
  return z.object({ data: dataSchema, meta: RequestMetaSchema });
}

/**
 * `{ data: { items }, meta: { requestId, pagination } }` for paginated listings; `extraMeta` adds
 * route-specific fields to `meta`.
 */
export function createPaginatedResponseSchema<T extends z.ZodType>(
  itemSchema: T,
  extraMeta: z.ZodRawShape = {},
) {
  return z.object({
    data: z.object({ items: z.array(itemSchema) }),
    meta: RequestMetaSchema.extend({ pagination: PaginationMetaSchema, ...extraMeta }),
  });
}
