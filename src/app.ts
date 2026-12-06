import { OpenAPIHono } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { Cache, CacheStrategy } from './infra/cache/index.js';
import type { AppDatabase } from './infra/database/client.js';
import type { ErpService } from './infra/erp/index.js';
import type { Logger } from './infra/telemetry/logger.js';
import { DrizzleStockRepository } from './modules/inventory/index.js';
import {
  DrizzleOrderRepository,
  GetOrderStatusUseCase,
  PlaceOrderUseCase,
  registerOrderRoutes,
} from './modules/orders/index.js';
import { ListProductsUseCase, registerProductRoutes } from './modules/products/index.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { ProblemDetailsSchema } from './shared/http/schemas/problem-details.schema.js';
import { validationHook } from './shared/http/validation-hook.js';

export type AppDeps = {
  logger: Logger;
  /** `ping` serves readiness; `db` serves the module repositories. */
  database: HealthDeps['database'] & { db: AppDatabase };
  /** Source of truth for catalog and price; every module that talks to the ERP shares this instance. */
  erp: ErpService;
  /** Storefront deadline for reading the ERP catalog. The default lives only in `config.ts`. */
  erpCatalogTimeoutMs: number;
  /** Checkout deadline for confirming prices in the ERP. The default lives only in `config.ts`. */
  erpPricingTimeoutMs: number;
  /** One instance per process (or a shared Redis): requests only see each other's entries through it. */
  catalogCache: Cache;
  /** Fresh, stale-while-revalidate and stale-if-error times for the ERP catalog. */
  catalogCacheStrategy: CacheStrategy;
};

export function createApp({
  logger,
  database,
  erp,
  erpCatalogTimeoutMs,
  erpPricingTimeoutMs,
  catalogCache,
  catalogCacheStrategy,
}: AppDeps) {
  const app = new OpenAPIHono({
    // zod validation failures (body, query, params) become a 422 with per-field errors, via onError.
    defaultHook: validationHook,
  });

  // Order matters: the context wraps the logger so every log line carries requestId/correlationId.
  app.use(requestContext());
  app.use(requestLogger(logger));
  app.onError(globalErrorHandler(logger));
  app.notFound(notFoundHandler);

  app.openAPIRegistry.register('ProblemDetails', ProblemDetailsSchema);

  registerHealthRoutes(app, { logger, database });

  // Storefront: products reads availability through the StockReader port, implemented by inventory.
  const listProducts = new ListProductsUseCase({
    erp,
    stock: new DrizzleStockRepository(database.db),
    logger,
    erpTimeoutMs: erpCatalogTimeoutMs,
    cache: catalogCache,
    cacheStrategy: catalogCacheStrategy,
  });
  registerProductRoutes(app, { listProducts });

  // Checkout: price confirmed in the ERP; stock reservation and order in a single orders-module transaction.
  const orders = new DrizzleOrderRepository(database.db);
  const placeOrder = new PlaceOrderUseCase({
    erp,
    orders,
    logger,
    erpTimeoutMs: erpPricingTimeoutMs,
  });
  registerOrderRoutes(app, { placeOrder, getOrderStatus: new GetOrderStatusUseCase({ orders }) });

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
