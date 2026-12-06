import { z } from 'zod';
import { ERP_FAULT_SCENARIOS } from '../erp-fault-scenarios.js';
import { ERP_OPERATIONS } from '../unstable-erp.service.js';

const rate = (description: string) => z.number().min(0).max(1).default(0).meta({ description, example: 0 });

/** Missing fields fall back to a healthy ERP, so `{}` means "no faults". */
export const ErpFaultsSchema = z
  .object({
    latencyMs: z
      .number()
      .int()
      .min(0)
      .default(0)
      .meta({ description: 'Latência fixa de cada chamada', example: 800 }),
    latencyJitterMs: z
      .number()
      .int()
      .min(0)
      .default(0)
      .meta({ description: 'Latência extra aleatória, entre 0 e este valor', example: 400 }),
    failureRate: rate('Fração das chamadas que falham com ERP indisponível (0 a 1)'),
    hangRate: rate('Fração das chamadas que nunca respondem: caem no timeout de quem chamou'),
    lostResponseRate: rate('Fração das chamadas que executam no ERP e não respondem'),
    holdRate: rate(
      'Fração das chamadas que ficam presas até um desfecho manual em `/devtools/erp/held-calls`',
    ),
    operations: z
      .array(z.enum(ERP_OPERATIONS))
      .default([...ERP_OPERATIONS])
      .meta({ description: 'Operações afetadas; as outras passam direto', example: ['createInvoice'] }),
  })
  .refine(
    ({ failureRate, hangRate, lostResponseRate, holdRate }) =>
      failureRate + hangRate + lostResponseRate + holdRate <= 1,
    {
      message: 'A soma de failureRate, hangRate, lostResponseRate e holdRate deve ser no máximo 1',
      path: ['failureRate'],
    },
  )
  .meta({ id: 'ErpFaults' });

export const ErpFaultScenarioParamsSchema = z.object({
  scenario: z.string().meta({
    description: `Cenário pronto: ${Object.keys(ERP_FAULT_SCENARIOS).join(', ')}`,
    example: 'down',
  }),
});
