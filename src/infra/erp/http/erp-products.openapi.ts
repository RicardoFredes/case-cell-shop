import { createRoute } from '@hono/zod-openapi';
import { okResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import {
  ErpProductChangesSchema,
  ErpProductParamsSchema,
  ErpProductStateSchema,
} from './erp-products.schema.js';

// Development only: never registered in production.

export const patchErpProductRoute = createRoute({
  method: 'patch',
  path: '/devtools/erp/products/{productId}',
  tags: ['devtools'],
  summary: 'Muda o preço ou o saldo de um produto no ERP simulado (só fora de produção)',
  description:
    'Simula uma alteração feita no ERP. A loja só enxerga a mudança depois do próximo sync de produtos ' +
    '(`POST /devtools/products/sync/run` roda um na hora). Vale para o ERP simulado desta instância.',
  request: {
    params: ErpProductParamsSchema,
    body: { required: true, content: { 'application/json': { schema: ErpProductChangesSchema } } },
  },
  responses: {
    200: okResponse(ErpProductStateSchema, 'Produto como ficou no ERP'),
    404: problemResponse('Produto inexistente no ERP (`ERP_PRODUCT_NOT_FOUND`)'),
    422: problemResponse('Alteração inválida (`VALIDATION_ERROR`)'),
  },
});
