import { z } from 'zod';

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
  .object({ items: z.array(CheckoutItemSchema).min(1).max(MAX_ITEMS) })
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
    status: z.literal('PENDING'),
    totalCents: z
      .number()
      .int()
      .meta({ description: 'Total em centavos, com os preços do ERP', example: 11980 }),
    currency: z.literal('BRL'),
  })
  .meta({ id: 'OrderAccepted' });
