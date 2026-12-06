import { z } from 'zod';
import { HELD_CALL_OUTCOMES } from '../erp-held-calls.js';
import { ERP_OPERATIONS } from '../unstable-erp.service.js';

export const HeldCallSchema = z
  .object({
    id: z.uuid().meta({ example: '3b241101-e2bb-4255-8caf-4136c566a962' }),
    operation: z.enum(ERP_OPERATIONS).meta({ example: 'createInvoice' }),
    orderId: z.uuid().nullable().meta({
      description: 'Pedido da chamada; `null` nas chamadas do catálogo',
      example: '0f8fad5b-d9cb-469f-a165-70867728950e',
    }),
    heldAt: z.iso.datetime().meta({ example: '2026-12-06T12:00:00.000Z' }),
    callerWaiting: z.boolean().meta({
      description: '`false` depois do timeout de quem chamou: o desfecho não chega a ninguém',
      example: true,
    }),
  })
  .meta({ id: 'ErpHeldCall' });

export const HeldCallListSchema = z
  .object({ items: z.array(HeldCallSchema) })
  .meta({ id: 'ErpHeldCallList' });

export const HeldCallParamsSchema = z.object({
  callId: z.uuid().meta({ example: '3b241101-e2bb-4255-8caf-4136c566a962' }),
});

export const ReleaseHeldCallRequestSchema = z
  .object({
    outcome: z.enum(HELD_CALL_OUTCOMES).meta({
      description:
        '`answer` executa a chamada no ERP (o `createInvoice` emite a nota); `reject` rejeita a fatura ' +
        '(só `createInvoice`); `fail` responde ERP indisponível. Nada é executado em `reject` e `fail`',
      example: 'answer',
    }),
  })
  .meta({ id: 'ReleaseErpHeldCallRequest' });

export const ReleasedHeldCallSchema = z
  .object({ call: HeldCallSchema, outcome: z.enum(HELD_CALL_OUTCOMES) })
  .meta({ id: 'ReleasedErpHeldCall' });
