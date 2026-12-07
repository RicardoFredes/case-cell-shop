import { z } from 'zod';

const NoteSchema = z.string().trim().min(1).max(500);

export const StuckOrderSchema = z
  .object({
    orderId: z.uuid(),
    status: z.enum(['PENDING', 'RECONCILING']),
    statusReason: z.string().nullable().meta({ example: 'lookup_timeout' }),
    attempts: z.number().int().meta({ description: 'Tentativas de reconciliação já gastas', example: 5 }),
    totalCents: z.number().int(),
    currency: z.literal('BRL'),
    invoicingStartedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'StuckOrder' });

export const ResolveOrderRequestSchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z.literal('INVOICED'),
      invoiceId: z
        .string()
        .trim()
        .min(1)
        .meta({ description: 'Nota confirmada no ERP', example: 'NF-000123' }),
      note: NoteSchema.optional(),
    }),
    z.object({
      status: z.literal('FAILED'),
      note: NoteSchema.meta({
        description: 'Obrigatória: a nota pode existir no ERP, então a decisão precisa de justificativa',
        example: 'ERP confirmou por telefone que não emitiu a nota',
      }),
    }),
  ])
  .meta({ id: 'ResolveOrderRequest' });

export const OrderOpsResultSchema = z
  .object({
    orderId: z.uuid(),
    status: z.enum(['INVOICED', 'FAILED', 'RECONCILING']).meta({ example: 'FAILED' }),
  })
  .meta({ id: 'OrderOpsResult' });
