import { createRoute } from '@hono/zod-openapi';
import { paginatedResponse, problemResponse } from '../../../shared/http/openapi/responses.js';
import { PaginationQuerySchema } from '../../../shared/http/schemas/envelope.schema.js';
import { ProductSchema } from './product.schema.js';

// Contrato das operações de products: método, caminho, entrada e todas as respostas.

export const listProductsRoute = createRoute({
  method: 'get',
  path: '/products',
  tags: ['products'],
  summary: 'Vitrine: catálogo e preço do ERP com a disponibilidade da loja',
  request: { query: PaginationQuerySchema },
  responses: {
    200: paginatedResponse(ProductSchema, 'Página da vitrine'),
    422: problemResponse('Parâmetros de paginação inválidos'),
    503: problemResponse('ERP indisponível ou sem resposta no prazo (`CATALOG_UNAVAILABLE`)', {
      retryAfter: true,
    }),
  },
});
