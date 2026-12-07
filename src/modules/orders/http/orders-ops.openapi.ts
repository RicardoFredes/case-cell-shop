import { createRoute } from '@hono/zod-openapi';
import { okResponse, paginatedResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import { PaginationQuerySchema } from '@/shared/http/schemas/envelope.schema.js';
import { OrderIdParamsSchema } from './order.schema.js';
import { OrderOpsResultSchema, ResolveOrderRequestSchema, StuckOrderSchema } from './orders-ops.schema.js';

// Development only for now: never registered in production (see the README's "Operação").

const TAGS = ['devtools'];
const NOT_FOUND = problemResponse('Pedido inexistente (`ORDER_NOT_FOUND`)');
const NOT_UNCERTAIN = problemResponse('Pedido já tem desfecho; nada mudou (`ORDER_NOT_UNCERTAIN`)');

export const listStuckOrdersRoute = createRoute({
  method: 'get',
  path: '/devtools/ops/orders/stuck',
  tags: TAGS,
  summary: 'Pedidos que esgotaram a reconciliação sem desfecho (só fora de produção)',
  request: { query: PaginationQuerySchema },
  responses: {
    200: paginatedResponse(StuckOrderSchema, 'Pedidos sem desfecho, mais antigos primeiro'),
    422: problemResponse('Paginação inválida (`VALIDATION_ERROR`)'),
  },
});

export const restartReconciliationRoute = createRoute({
  method: 'post',
  path: '/devtools/ops/orders/{orderId}/reconciliation/restart',
  tags: TAGS,
  summary: 'Devolve um pedido sem desfecho à reconciliação (só fora de produção)',
  description: 'Zera as tentativas; o próximo ciclo consulta a nota no ERP antes de faturar de novo.',
  request: { params: OrderIdParamsSchema },
  responses: {
    200: okResponse(OrderOpsResultSchema, 'Pedido de volta ao job'),
    404: NOT_FOUND,
    409: NOT_UNCERTAIN,
  },
});

export const resolveOrderRoute = createRoute({
  method: 'post',
  path: '/devtools/ops/orders/{orderId}/resolve',
  tags: TAGS,
  summary: 'Resolve à mão um pedido sem desfecho (só fora de produção)',
  description:
    '`INVOICED` com a nota confirmada no ERP, ou `FAILED` com justificativa (devolve o estoque). Não chama ' +
    'o ERP. O `statusReason` vira `manual`.',
  request: {
    params: OrderIdParamsSchema,
    body: { required: true, content: { 'application/json': { schema: ResolveOrderRequestSchema } } },
  },
  responses: {
    200: okResponse(OrderOpsResultSchema, 'Pedido resolvido'),
    404: NOT_FOUND,
    409: NOT_UNCERTAIN,
    422: problemResponse('`invoiceId` ou `note` ausentes (`VALIDATION_ERROR`)'),
  },
});
