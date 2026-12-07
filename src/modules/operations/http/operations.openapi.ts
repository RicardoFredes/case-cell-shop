import { createRoute } from '@hono/zod-openapi';
import { okResponse, paginatedResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import {
  DeadLetterActionResultSchema,
  DeadLetterParamsSchema,
  DeadLetterSchema,
  DiscardDeadLetterRequestSchema,
  ListDeadLettersQuerySchema,
  ReprocessBatchResultSchema,
  ReprocessDeadLettersRequestSchema,
} from './dead-letter.schema.js';

// Development only for now: never registered in production (see the README's "Operação").

const PATH = '/devtools/ops/dead-letters';
const TAGS = ['devtools'];
const json = <T>(schema: T) => ({ required: true, content: { 'application/json': { schema } } });

export const listDeadLettersRoute = createRoute({
  method: 'get',
  path: PATH,
  tags: TAGS,
  summary: 'Mensagens da DLQ, mais antiga primeiro (só fora de produção)',
  request: { query: ListDeadLettersQuerySchema },
  responses: {
    200: paginatedResponse(DeadLetterSchema, 'Mensagens da DLQ'),
    422: problemResponse('Filtro ou paginação inválidos (`VALIDATION_ERROR`)'),
  },
});

export const reprocessDeadLetterRoute = createRoute({
  method: 'post',
  path: `${PATH}/{id}/reprocess`,
  tags: TAGS,
  summary: 'Publica de novo uma mensagem da DLQ (só fora de produção)',
  description:
    'Publica a mensagem original, com o mesmo id, e marca `reprocessed`. O consumer é idempotente: um pedido ' +
    'que já saiu de `PENDING` não chama o ERP. Se voltar a falhar, cai na DLQ como uma linha nova.',
  request: { params: DeadLetterParamsSchema },
  responses: {
    200: okResponse(DeadLetterActionResultSchema, 'Mensagem publicada'),
    404: problemResponse('Mensagem inexistente (`DEAD_LETTER_NOT_FOUND`)'),
    409: problemResponse('Mensagem já reprocessada ou descartada (`DEAD_LETTER_ALREADY_RESOLVED`)'),
    503: problemResponse('Fila indisponível; a mensagem continua pendente (`QUEUE_UNAVAILABLE`)'),
  },
});

export const reprocessDeadLettersRoute = createRoute({
  method: 'post',
  path: `${PATH}/reprocess`,
  tags: TAGS,
  summary: 'Publica de novo, em lote, as mensagens pendentes da DLQ (só fora de produção)',
  description:
    'Para depois de uma queda (ex.: o banco). Mais antigas primeiro, uma transação por mensagem: a que não ' +
    'publicar continua pendente e não interrompe as outras.',
  request: { body: json(ReprocessDeadLettersRequestSchema) },
  responses: {
    200: okResponse(ReprocessBatchResultSchema, 'Resultado do lote'),
    422: problemResponse('Filtro ou `limit` inválidos (`VALIDATION_ERROR`)'),
  },
});

export const discardDeadLetterRoute = createRoute({
  method: 'post',
  path: `${PATH}/{id}/discard`,
  tags: TAGS,
  summary: 'Descarta uma mensagem da DLQ que reprocessar não conserta (só fora de produção)',
  description: 'A linha fica marcada `discarded`, nunca apagada.',
  request: { params: DeadLetterParamsSchema, body: json(DiscardDeadLetterRequestSchema) },
  responses: {
    200: okResponse(DeadLetterActionResultSchema, 'Mensagem descartada'),
    404: problemResponse('Mensagem inexistente (`DEAD_LETTER_NOT_FOUND`)'),
    409: problemResponse('Mensagem já reprocessada ou descartada (`DEAD_LETTER_ALREADY_RESOLVED`)'),
    422: problemResponse('`note` ausente ou vazia (`VALIDATION_ERROR`)'),
  },
});
