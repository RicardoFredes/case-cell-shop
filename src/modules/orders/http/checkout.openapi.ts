import { createRoute } from '@hono/zod-openapi';
import { acceptedResponse, problemResponse } from '../../../shared/http/openapi/responses.js';
import { CheckoutRequestSchema, OrderAcceptedSchema } from './checkout.schema.js';

export const checkoutRoute = createRoute({
  method: 'post',
  path: '/checkout',
  tags: ['orders'],
  summary: 'Inicia a compra: confirma preços, reserva o estoque e cria o pedido PENDING',
  request: {
    body: { required: true, content: { 'application/json': { schema: CheckoutRequestSchema } } },
  },
  responses: {
    202: acceptedResponse(
      OrderAcceptedSchema,
      'Pedido criado e estoque reservado; o faturamento é assíncrono',
    ),
    400: problemResponse('JSON malformado (`MALFORMED_JSON`)'),
    409: problemResponse('Sem estoque (`OUT_OF_STOCK`) ou preço mudou (`PRICE_CHANGED`); nada foi reservado'),
    422: problemResponse('Corpo inválido (`VALIDATION_ERROR`) ou produto inexistente (`PRODUCT_NOT_FOUND`)'),
    503: problemResponse('ERP indisponível para confirmar preços (`PRICING_UNAVAILABLE`)', {
      retryAfter: true,
    }),
  },
});
