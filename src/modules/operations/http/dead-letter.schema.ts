import { z } from 'zod';
import { PaginationQuerySchema } from '@/shared/http/schemas/envelope.schema.js';

const DEAD_LETTER_REASONS = ['max_attempts', 'non_retryable', 'shutdown'] as const;

const FilterShape = {
  type: z.string().min(1).optional().meta({ example: 'order.placed' }),
  reason: z.enum(DEAD_LETTER_REASONS).optional().meta({ example: 'max_attempts' }),
};

export const ListDeadLettersQuerySchema = PaginationQuerySchema.extend({
  status: z
    .enum(['pending', 'resolved'])
    .default('pending')
    .meta({ description: '`pending`: ainda sem desfecho; `resolved`: reprocessadas ou descartadas' }),
  ...FilterShape,
});

export const DeadLetterParamsSchema = z.object({
  id: z.uuid().meta({ example: '3b241101-e2bb-4255-8caf-4136c566a962' }),
});

export const DeadLetterSchema = z
  .object({
    id: z.uuid(),
    message: z.object({
      id: z.string().meta({ description: 'Id original da mensagem; o reprocesso publica com o mesmo id' }),
      type: z.string().meta({ example: 'order.placed' }),
      payload: z.unknown(),
      correlationId: z.string(),
    }),
    attempts: z.number().int(),
    reason: z.enum(DEAD_LETTER_REASONS),
    lastError: z.string(),
    deadLetteredAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().nullable(),
    resolution: z.enum(['reprocessed', 'discarded']).nullable(),
  })
  .meta({ id: 'DeadLetter' });

export const ReprocessDeadLettersRequestSchema = z
  .object({
    ...FilterShape,
    limit: z.number().int().min(1).max(100).meta({ description: 'Máximo de mensagens no lote', example: 50 }),
  })
  .meta({ id: 'ReprocessDeadLettersRequest' });

export const ReprocessBatchResultSchema = z
  .object({
    reprocessed: z.number().int().meta({ example: 12 }),
    failed: z.number().int().meta({ description: 'Continuam pendentes', example: 0 }),
  })
  .meta({ id: 'ReprocessDeadLettersResult' });

export const DiscardDeadLetterRequestSchema = z
  .object({
    note: z.string().trim().min(1).max(500).meta({
      description: 'Por que a mensagem não será reprocessada; vai para o log `ops.action`',
      example: 'payload de versão desconhecida, gerado por um deploy revertido',
    }),
  })
  .meta({ id: 'DiscardDeadLetterRequest' });

export const DeadLetterActionResultSchema = z
  .object({ id: z.uuid(), resolution: z.enum(['reprocessed', 'discarded']) })
  .meta({ id: 'DeadLetterActionResult' });
