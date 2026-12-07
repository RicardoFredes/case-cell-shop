import { z } from 'zod';

export const ErpProductParamsSchema = z.object({
  productId: z.string().meta({ description: 'Id do produto no ERP', example: 'produto_estoque_alto' }),
});

export const ErpProductChangesSchema = z
  .object({
    priceCents: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({ description: 'Preço novo em centavos', example: 5990 }),
    stockOnHand: z
      .number()
      .int()
      .min(0)
      .optional()
      .meta({ description: 'Saldo físico novo no ERP', example: 10 }),
  })
  .refine(({ priceCents, stockOnHand }) => priceCents !== undefined || stockOnHand !== undefined, {
    message: 'Informe priceCents, stockOnHand ou os dois',
    path: ['priceCents'],
  })
  .meta({ id: 'ErpProductChanges' });

export const ErpProductStateSchema = z
  .object({
    id: z.string().meta({ example: 'produto_estoque_alto' }),
    priceCents: z.number().int().meta({ example: 5990 }),
    stockOnHand: z.number().int().meta({ example: 10 }),
    updatedAt: z.iso.datetime().meta({
      description: 'Quando o ERP registrou a alteração; é o que o sync de produtos lê',
      example: '2026-12-07T12:00:00.000Z',
    }),
  })
  .meta({ id: 'ErpProductState' });
