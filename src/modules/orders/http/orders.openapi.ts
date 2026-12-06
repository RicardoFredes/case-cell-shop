import { createRoute } from '@hono/zod-openapi';
import { acceptedResponse, problemResponse } from '../../../shared/http/openapi/responses.js';
import { CheckoutRequestSchema, IdempotencyHeadersSchema, OrderAcceptedSchema } from './order.schema.js';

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
