import { createRoute } from '@hono/zod-openapi';
import { z } from 'zod';
import { paginatedResponse, problemResponse } from '../../../shared/http/openapi/responses.js';
import { PaginationQuerySchema } from '../../../shared/http/schemas/envelope.schema.js';
import { ProductSchema } from './product.schema.js';

const CatalogCacheMetaSchema = z
  .object({
    stale: z.boolean().meta({
      description: 'O catálogo passou do tempo fresh no cache: preços podem ter mudado no ERP',
      example: false,
    }),
    ageSeconds: z.number().int().meta({ description: 'Age do catálogo servido, em segundos', example: 0 }),
  })
  .meta({ id: 'CatalogCacheMeta' });

export const listProductsRoute = createRoute({
  method: 'get',
  path: '/products',
  tags: ['products'],
  summary: 'Vitrine: catálogo e preço do ERP com a disponibilidade da loja',
  request: { query: PaginationQuerySchema },
  responses: {
    200: paginatedResponse(ProductSchema, 'Página da vitrine', {
      meta: { cache: CatalogCacheMetaSchema },
      headers: {
        Age: { description: 'Age do catálogo servido, em segundos (RFC 9111)', schema: { type: 'integer' } },
      },
    }),
    422: problemResponse('Parâmetros de paginação inválidos'),
    503: problemResponse('ERP indisponível ou sem resposta no prazo (`CATALOG_UNAVAILABLE`)', {
      retryAfter: true,
    }),
  },
});
