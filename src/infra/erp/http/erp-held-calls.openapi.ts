import { createRoute } from '@hono/zod-openapi';
import { okResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import {
  HeldCallListSchema,
  HeldCallParamsSchema,
  ReleasedHeldCallSchema,
  ReleaseHeldCallRequestSchema,
} from './erp-held-calls.schema.js';

// Development only: never registered in production.

const PATH = '/devtools/erp/held-calls';
const TAGS = ['devtools'];

export const listHeldCallsRoute = createRoute({
  method: 'get',
  path: PATH,
  tags: TAGS,
  summary: 'Chamadas presas no ERP simulado, mais antiga primeiro (só fora de produção)',
  description:
    'Uma chamada fica presa quando cai no `holdRate` (cenário `manual-invoicing`). Continua presa depois do ' +
    'timeout de quem chamou, até um desfecho manual.',
  responses: { 200: okResponse(HeldCallListSchema, 'Chamadas presas') },
});

export const releaseHeldCallRoute = createRoute({
  method: 'post',
  path: `${PATH}/{callId}/release`,
  tags: TAGS,
  summary: 'Escolhe o desfecho de uma chamada presa no ERP simulado (só fora de produção)',
  description:
    'Antes do timeout de quem chamou, o desfecho chega a ele. Depois, só o ERP muda: `answer` num ' +
    '`createInvoice` emite a nota que a loja não recebeu, o caso que a reconciliação resolve.',
  request: {
    params: HeldCallParamsSchema,
    body: { required: true, content: { 'application/json': { schema: ReleaseHeldCallRequestSchema } } },
  },
  responses: {
    200: okResponse(ReleasedHeldCallSchema, 'Desfecho aplicado'),
    404: problemResponse('Chamada inexistente ou já solta (`ERP_HELD_CALL_NOT_FOUND`)'),
    409: problemResponse('`reject` fora do `createInvoice` (`ERP_HELD_CALL_INVALID_OUTCOME`)'),
    422: problemResponse('`callId` ou `outcome` inválido (`VALIDATION_ERROR`)'),
  },
});
