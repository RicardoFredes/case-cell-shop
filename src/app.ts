import { OpenAPIHono, z } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { Logger } from './infra/telemetry/logger.js';
import { ValidationError } from './shared/errors/index.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { ProblemDetailsSchema } from './shared/http/problem-details.js';

export type AppDeps = {
  logger: Logger;
  database: HealthDeps['database'];
};

export function createApp({ logger, database }: AppDeps) {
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

  registerHealthRoutes(app, { logger, database });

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
