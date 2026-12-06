import { createRoute } from '@hono/zod-openapi';
import { okResponse, problemResponse } from '@/shared/http/openapi/responses.js';
import { ErpFaultScenarioParamsSchema, ErpFaultsSchema } from './erp-faults.schema.js';

// Development only: never registered in production.

const PATH = '/devtools/erp/faults';
const TAGS = ['devtools'];
const CURRENT = okResponse(ErpFaultsSchema, 'Configuração de falhas em vigor');

export const getErpFaultsRoute = createRoute({
  method: 'get',
  path: PATH,
  tags: TAGS,
  summary: 'Falhas simuladas do ERP em vigor (só fora de produção)',
  responses: { 200: CURRENT },
});

export const putErpFaultsRoute = createRoute({
  method: 'put',
  path: PATH,
  tags: TAGS,
  summary: 'Troca as falhas simuladas do ERP com a API no ar (só fora de produção)',
  description:
    'Vale na hora para a vitrine, o checkout e o worker desta instância. Campos ausentes ficam saudáveis; ' +
    'um restart volta tudo a zero.',
  request: { body: { required: true, content: { 'application/json': { schema: ErpFaultsSchema } } } },
  responses: {
    200: CURRENT,
    422: problemResponse('Configuração inválida (`VALIDATION_ERROR`)'),
  },
});

export const putErpFaultScenarioRoute = createRoute({
  method: 'put',
  path: `${PATH}/scenarios/{scenario}`,
  tags: TAGS,
  summary: 'Aplica um cenário pronto de falhas do ERP (só fora de produção)',
  request: { params: ErpFaultScenarioParamsSchema },
  responses: {
    200: CURRENT,
    404: problemResponse('Cenário inexistente (`ERP_SCENARIO_NOT_FOUND`)'),
  },
});

export const deleteErpFaultsRoute = createRoute({
  method: 'delete',
  path: PATH,
  tags: TAGS,
  summary: 'Volta o ERP ao normal, sem falhas (só fora de produção)',
  responses: { 200: CURRENT },
});
