import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { Logger } from './infra/telemetry/logger.js';
import { ValidationError } from './shared/errors/index.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import {
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER,
  requestContext,
} from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { ProblemDetailsSchema } from './shared/http/problem-details.js';

const HealthResponse = z
  .object({
    status: z.literal('ok'),
    uptimeSeconds: z.number().openapi({ example: 42.1 }),
  })
  .openapi('HealthResponse');

const traceHeaders = {
  [REQUEST_ID_HEADER]: { description: 'ID desta requisição', schema: { type: 'string' as const } },
  [CORRELATION_ID_HEADER]: {
    description: 'ID da jornada entre serviços (ecoado do cliente ou gerado)',
    schema: { type: 'string' as const },
  },
};

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['infra'],
  summary: 'Verifica se o serviço está de pé',
  responses: {
    200: {
      description: 'Serviço saudável',
      headers: traceHeaders,
      content: { 'application/json': { schema: HealthResponse } },
    },
  },
});

export type AppDeps = {
  logger: Logger;
};

export function createApp({ logger }: AppDeps) {
  const app = new OpenAPIHono({
    // Falha de validação do zod vira ValidationError e sai como Problem Details pelo onError.
    defaultHook: (result) => {
      if (!result.success) {
        throw new ValidationError('Requisição inválida', z.treeifyError(result.error));
      }
    },
  });

  // Ordem importa: o contexto envolve o logger para que toda linha carregue requestId/correlationId.
  app.use(requestContext());
  app.use(requestLogger(logger));
  app.onError(globalErrorHandler(logger));
  app.notFound(notFoundHandler);

  app.openAPIRegistry.register('ProblemDetails', ProblemDetailsSchema);

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const, uptimeSeconds: process.uptime() }, 200));

  app.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'CaseCellShop API',
      version: '0.1.0',
      description:
        'Vitrine com cache, checkout assíncrono e acompanhamento de pedidos. ' +
        'Erros seguem Problem Details (RFC 9457) com `application/problem+json`.',
    },
  });
  app.get('/docs', Scalar({ url: '/openapi.json' }));

  return app;
}

export type App = ReturnType<typeof createApp>;
