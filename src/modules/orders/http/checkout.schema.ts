import { z } from '@hono/zod-openapi';

// Contrato HTTP do checkout. Teto de 100 itens: técnico, contra payload abusivo e transação longa.

const MAX_ITEMS = 100;

const CheckoutItemSchema = z
  .object({
    productId: z.string().min(1).openapi({ example: 'case-iphone-15-silicone' }),
    quantity: z.number().int().min(1).openapi({ example: 2 }),
    expectedUnitPriceCents: z.number().int().min(0).openapi({
      description: 'Preço unitário que o cliente viu, em centavos. Diferente do atual → 409 PRICE_CHANGED',
      example: 5990,
    }),
  })
  .openapi('CheckoutItem');

export const CheckoutRequestSchema = z
  .object({ items: z.array(CheckoutItemSchema).min(1).max(MAX_ITEMS) })
  .superRefine(({ items }, ctx) => {
    // Produto repetido: o cliente soma as quantidades num item só; a API não adivinha a intenção.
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
  .openapi('CheckoutRequest');

export const OrderAcceptedSchema = z
  .object({
    orderId: z.uuid().openapi({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    status: z.literal('PENDING'),
    totalCents: z
      .number()
      .int()
      .openapi({ description: 'Total em centavos, com os preços do ERP', example: 11980 }),
    currency: z.literal('BRL'),
  })
  .openapi('OrderAccepted');
