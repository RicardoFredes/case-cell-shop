import { OpenAPIHono } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { ErpService } from './infra/erp/index.js';
import type { Logger } from './infra/telemetry/logger.js';
import { ValidationError } from './shared/errors/index.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { ProblemDetailsSchema } from './shared/http/schemas/problem-details.schema.js';

export type AppDeps = {
  logger: Logger;
  database: HealthDeps['database'];
  /** Fonte de catálogo e preço; os módulos que usam o ERP recebem esta instância. */
  erp: ErpService;
};

export function createApp({ logger, database }: AppDeps) {
  const app = new OpenAPIHono({
    // Falha de validação do zod (body, query, params) vira 422 com erros por campo, via onError.
    defaultHook: (result) => {
      if (!result.success) {
        throw new ValidationError(
          'Um ou mais campos são inválidos.',
          result.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
        );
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
