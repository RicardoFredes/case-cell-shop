import { z } from 'zod';
import { ORDER_STATUSES } from '@/modules/orders/order-status.js';
import { PAYMENT_STATUSES } from '@/modules/orders/payment-status.js';

// The 100-item cap is technical: it guards against abusive payloads and long transactions.

const MAX_ITEMS = 100;

const CheckoutItemSchema = z
  .object({
    productId: z.string().min(1).meta({ example: 'case-iphone-15-silicone' }),
    quantity: z.number().int().min(1).meta({ example: 2 }),
    expectedUnitPriceCents: z.number().int().min(0).meta({
      description: 'Preço unitário que o cliente viu, em centavos. Diferente do atual → 409 PRICE_CHANGED',
      example: 5990,
    }),
  })
  .meta({ id: 'CheckoutItem' });

export const CheckoutRequestSchema = z
  .object({
    items: z.array(CheckoutItemSchema).min(1).max(MAX_ITEMS),
    // Free-form on purpose: the payment is simulated, so nothing here is validated, stored or logged.
    payment: z
      .record(z.string(), z.unknown())
      .optional()
      .meta({
        description:
          'Dados de pagamento, só ilustrativos: o pagamento é simulado e sempre aprovado. Não é validado, ' +
          'guardado nem entra na comparação da `Idempotency-Key`.',
        example: { method: 'card', token: 'tok_fake' },
      }),
  })
  .superRefine(({ items }, ctx) => {
    // Repeated product: the client must merge the quantities into one item; the API does not guess intent.
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.productId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'productId'],
          message: 'Produto repetido no pedido; some as quantidades num item só.',
        });
      }
      seen.add(item.productId);
    });
  })
  .meta({ id: 'CheckoutRequest' });

export const OrderAcceptedSchema = z
  .object({
    orderId: z.uuid().meta({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    status: z.enum(ORDER_STATUSES).meta({
      description:
        '`PENDING` no pedido novo. Na repetição com a mesma `Idempotency-Key`, o status atual do pedido',
      example: 'PENDING',
    }),
    totalCents: z
      .number()
      .int()
      .meta({ description: 'Total em centavos, com os preços do ERP', example: 11980 }),
    currency: z.literal('BRL'),
  })
  .meta({ id: 'OrderAccepted' });

export const IdempotencyHeadersSchema = z.object({
  'idempotency-key': z
    .string()
    .min(1)
    .max(255)
    .meta({
      description:
        'Obrigatório. Gere um UUID por compra e repita o mesmo valor em toda nova tentativa dela: a repetição ' +
        'devolve o mesmo pedido (`Idempotent-Replayed: true`) sem reservar estoque de novo.',
      example: '5b2f6c1e-8d7a-4c3b-9e0f-1a2b3c4d5e6f',
    }),
});

export const OrderIdParamsSchema = z.object({
  orderId: z.uuid().meta({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
});

export const OrderStatusSchema = z
  .object({
    orderId: z.uuid().meta({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    status: z.enum(ORDER_STATUSES).meta({
      description:
        '`PENDING`: estoque reservado, aguardando pagamento e faturamento. `INVOICED`: faturado (final). ' +
        '`RECONCILING`: o ERP não respondeu no prazo e o resultado está sendo confirmado. ' +
        '`FAILED`: o ERP recusou o faturamento e o estoque foi liberado (final).',
      example: 'PENDING',
    }),
    paymentStatus: z
      .enum(PAYMENT_STATUSES)
      .nullable()
      .meta({
        description:
          '`null`: pagamento ainda não autorizado. `AUTHORIZED`: valor reservado no gateway, sem cobrança. ' +
          '`CAPTURED`: cobrado, depois do pedido faturado. `CANCELLED`: autorização desfeita, depois do ' +
          'pedido `FAILED`.',
        example: 'AUTHORIZED',
      }),
    totalCents: z.number().int().meta({ example: 11980 }),
    currency: z.literal('BRL'),
    createdAt: z.iso.datetime().meta({ example: '2026-12-06T12:00:00.000Z' }),
  })
  .meta({ id: 'OrderStatus' });

/** Outcomes a developer may force on a `PENDING` order; the same ones the worker reaches. */
const FORCED_STATUSES = ['INVOICED', 'RECONCILING', 'FAILED'] as const;

export const ForceOrderStatusRequestSchema = z
  .object({
    status: z.enum(FORCED_STATUSES).meta({
      description:
        '`INVOICED` grava uma nota simulada; `RECONCILING` mantém o estoque reservado; `FAILED` devolve o estoque',
      example: 'FAILED',
    }),
  })
  .meta({ id: 'ForceOrderStatusRequest' });

export const ForcedOrderStatusSchema = z
  .object({
    orderId: z.uuid().meta({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    status: z.enum(FORCED_STATUSES).meta({ example: 'FAILED' }),
  })
  .meta({ id: 'ForcedOrderStatus' });

const count = (description: string) => z.number().int().min(0).meta({ description, example: 0 });

export const ReconciliationSummarySchema = z
  .object({
    invoiced: count('O ERP já tinha a nota: pedido `INVOICED` sem faturar de novo'),
    reinvoiced: count('O ERP não tinha a nota e faturou agora'),
    failed: count(
      '`FAILED` com o estoque devolvido: ERP rejeitou ou confirmou que não há nota na última tentativa',
    ),
    retried: count('Sem desfecho (timeout ou erro do ERP): volta num ciclo seguinte'),
    exhausted: count('Tentativas esgotadas sem confirmação do ERP: fica para operação'),
  })
  .meta({ id: 'ReconciliationSummary' });
