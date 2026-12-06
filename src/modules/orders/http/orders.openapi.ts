import { createRoute } from '@hono/zod-openapi';
import { acceptedResponse, okResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import {
  CheckoutRequestSchema,
  ForcedOrderStatusSchema,
  ForceOrderStatusRequestSchema,
  IdempotencyHeadersSchema,
  OrderAcceptedSchema,
  OrderIdParamsSchema,
  OrderStatusSchema,
  ReconciliationSummarySchema,
} from './order.schema.js';

export const checkoutRoute = createRoute({
  method: 'post',
  path: '/checkout',
  tags: ['checkout'],
  summary: 'Inicia a compra: confirma preços, reserva o estoque e cria o pedido PENDING',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { required: true, content: { 'application/json': { schema: CheckoutRequestSchema } } },
  },
  responses: {
    202: acceptedResponse(
      OrderAcceptedSchema,
      'Pedido criado e estoque reservado; o faturamento é assíncrono. Na repetição com a mesma ' +
        '`Idempotency-Key` e o mesmo corpo, devolve o mesmo pedido com `Idempotent-Replayed: true`',
    ),
    400: problemResponse(
      'JSON malformado (`MALFORMED_JSON`) ou `Idempotency-Key` ausente (`IDEMPOTENCY_KEY_MISSING`) ou ' +
        'inválida (`IDEMPOTENCY_KEY_INVALID`)',
    ),
    409: problemResponse('Sem estoque (`OUT_OF_STOCK`) ou preço mudou (`PRICE_CHANGED`); nada foi reservado'),
    422: problemResponse(
      'Corpo inválido (`VALIDATION_ERROR`), produto inexistente (`PRODUCT_NOT_FOUND`) ou ' +
        '`Idempotency-Key` já usada com outro pedido (`IDEMPOTENCY_KEY_REUSED`)',
    ),
    503: problemResponse('ERP indisponível para confirmar preços (`PRICING_UNAVAILABLE`)', {
      retryAfter: true,
    }),
  },
});

export const orderStatusRoute = createRoute({
  method: 'get',
  path: '/orders/{orderId}/status',
  tags: ['orders'],
  summary: 'Acompanha o pedido criado pelo checkout (destino do `Location` do 202)',
  request: { params: OrderIdParamsSchema },
  responses: {
    200: {
      ...okResponse(OrderStatusSchema, 'Status atual do pedido'),
      headers: {
        'Cache-Control': {
          description: 'Sempre `no-store`: o status muda com o tempo',
          schema: { type: 'string' as const },
        },
        'Retry-After': {
          description:
            'Só enquanto o status não é final (`PENDING`, `RECONCILING`): segundos até consultar de novo',
          schema: { type: 'integer' as const },
        },
      },
    },
    404: problemResponse('Pedido inexistente (`ORDER_NOT_FOUND`)'),
    422: problemResponse('`orderId` fora do formato UUID (`VALIDATION_ERROR`)'),
  },
});

/** Development only: never registered in production. */
export const forceOrderStatusRoute = createRoute({
  method: 'put',
  path: '/devtools/orders/{orderId}/status',
  tags: ['devtools'],
  summary: 'Força um desfecho do worker num pedido PENDING (só fora de produção)',
  description:
    'Aplica a mesma transição do worker: `FAILED` devolve o estoque e `INVOICED` grava uma nota simulada ' +
    '(`devtools-<uuid>`). Para o pedido ficar `PENDING` tempo suficiente, suba a API com ' +
    '`OUTBOX_POLL_INTERVAL_MS=60000`.',
  request: {
    params: OrderIdParamsSchema,
    body: { required: true, content: { 'application/json': { schema: ForceOrderStatusRequestSchema } } },
  },
  responses: {
    200: okResponse(ForcedOrderStatusSchema, 'Status aplicado'),
    404: problemResponse('Pedido inexistente (`ORDER_NOT_FOUND`)'),
    409: problemResponse('Pedido fora de `PENDING` (`ORDER_NOT_PENDING`)'),
    422: problemResponse('`orderId` ou `status` inválido (`VALIDATION_ERROR`)'),
  },
});

export const runReconciliationRoute = createRoute({
  method: 'post',
  path: '/devtools/reconciliation/run',
  tags: ['devtools'],
  summary: 'Roda um ciclo de reconciliação na hora (só fora de produção)',
  description:
    'Pega todos os pedidos incertos (`RECONCILING`, ou `PENDING` com faturamento iniciado), ignorando a janela ' +
    'de acomodação e o backoff, e decide cada um consultando a nota no ERP. Também pega um pedido cuja ' +
    'chamada ao ERP ainda está em andamento: use depois do timeout do faturamento.',
  responses: {
    200: okResponse(ReconciliationSummarySchema, 'Resumo do ciclo'),
  },
});
