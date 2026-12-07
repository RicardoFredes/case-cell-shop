import { createRoute } from '@hono/zod-openapi';
import { okResponse } from '@/shared/http/openapi/responses.js';
import { ProductSyncSummarySchema } from './product-sync.schema.js';

// Development only: never registered in production.

export const runProductSyncRoute = createRoute({
  method: 'post',
  path: '/devtools/products/sync/run',
  tags: ['devtools'],
  summary: 'Roda um ciclo do sync de produtos na hora (só fora de produção)',
  description:
    'Lê no ERP os produtos alterados desde o último sync e grava saldo e preço no espelho da loja, sem ' +
    'esperar o intervalo do job. Se o ERP falhar, responde `200` com o que deu para aplicar.',
  responses: { 200: okResponse(ProductSyncSummarySchema, 'Resumo do ciclo') },
});
