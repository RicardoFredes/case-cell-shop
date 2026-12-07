import { z } from 'zod';

export const ProductSyncSummarySchema = z
  .object({
    applied: z
      .number()
      .int()
      .meta({ description: 'Produtos com saldo ou preço alterado no espelho', example: 2 }),
    pages: z.number().int().meta({ description: 'Páginas lidas do ERP', example: 1 }),
  })
  .meta({ id: 'ProductSyncSummary' });
