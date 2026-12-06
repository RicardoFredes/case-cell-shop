import { OpenAPIHono } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { AppDatabase } from './infra/database/client.js';
import type { ErpService } from './infra/erp/index.js';
import type { Logger } from './infra/telemetry/logger.js';
import { DrizzleStockRepository } from './modules/inventory/index.js';
import { DrizzleOrderRepository, PlaceOrderUseCase, registerCheckoutRoutes } from './modules/orders/index.js';
import { ListProductsUseCase, registerProductRoutes } from './modules/products/index.js';
import { ValidationError } from './shared/errors/index.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { ProblemDetailsSchema } from './shared/http/schemas/problem-details.schema.js';

export type AppDeps = {
  logger: Logger;
  /** `ping` para a readiness; `db` para os repositórios dos módulos. */
  database: HealthDeps['database'] & { db: AppDatabase };
  /** Fonte de catálogo e preço; os módulos que usam o ERP recebem esta instância. */
  erp: ErpService;
  /** Prazo da leitura do catálogo no ERP pela vitrine. O padrão vive só no `config.ts`. */
  erpCatalogTimeoutMs: number;
  /** Prazo da confirmação de preços no ERP pelo checkout. O padrão vive só no `config.ts`. */
  erpPricingTimeoutMs: number;
};

export function createApp({ logger, database, erp, erpCatalogTimeoutMs, erpPricingTimeoutMs }: AppDeps) {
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

  // Vitrine: products lê a disponibilidade pela porta StockReader; quem a implementa é o inventory.
  const listProducts = new ListProductsUseCase({
    erp,
    stock: new DrizzleStockRepository(database.db),
    logger,
    erpTimeoutMs: erpCatalogTimeoutMs,
  });
  registerProductRoutes(app, { listProducts });

  // Checkout: preço confirmado no ERP; reserva de estoque e pedido numa transação do módulo orders.
  const placeOrder = new PlaceOrderUseCase({
    erp,
    orders: new DrizzleOrderRepository(database.db),
    logger,
    erpTimeoutMs: erpPricingTimeoutMs,
  });
  registerCheckoutRoutes(app, { placeOrder });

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
