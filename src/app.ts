import { OpenAPIHono } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import type { UseCases } from './composition/use-cases.js';
import { registerErpDevtoolsRoutes } from './infra/erp/http/erp-faults.routes.js';
import { registerErpHeldCallsRoutes } from './infra/erp/http/erp-held-calls.routes.js';
import {
  type ErpProductsRoutesDeps,
  registerErpProductsRoutes,
} from './infra/erp/http/erp-products.routes.js';
import type { ErpFaultSettings, ErpHeldCalls } from './infra/erp/index.js';
import type { Logger } from './infra/telemetry/logger.js';
import type { Telemetry } from './infra/telemetry/telemetry.js';
import {
  type InventoryDevtoolsRoutesDeps,
  registerInventoryDevtoolsRoutes,
} from './modules/inventory/index.js';
import { registerOperationsRoutes } from './modules/operations/index.js';
import {
  registerOrderDevtoolsRoutes,
  registerOrderOpsRoutes,
  registerOrderRoutes,
} from './modules/orders/index.js';
import { registerProductRoutes } from './modules/products/index.js';
import { registerDevtoolsUiRoutes } from './shared/http/devtools-ui.routes.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { METRICS_PATH, registerMetricsRoutes } from './shared/http/metrics.routes.js';
import { cors } from './shared/http/middlewares/cors.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { httpTelemetry } from './shared/http/middlewares/telemetry.js';
import { ProblemDetailsSchema } from './shared/http/schemas/problem-details.schema.js';
import { validationHook } from './shared/http/validation-hook.js';

export type AppDeps = {
  logger: Logger;
  database: HealthDeps['database'];
  /** Reported by readiness, never fails it. */
  cacheHealth: HealthDeps['cache'];
  /** Reported by readiness, never fails it; absent with the in-memory queue. */
  queueHealth?: HealthDeps['queue'];
  /** Origins allowed to call the API from a browser; `*` allows any. */
  corsOrigins: string[];
  /** Registers the `/devtools` routes, which force states by hand. Never `true` in production. */
  devtools: boolean;
  /** Simulated ERP faults, controlled by a devtools route; absent when the ERP is not wrapped. */
  erpFaults?: ErpFaultSettings;
  /** ERP calls held for a manual outcome, controlled by a devtools route; absent like `erpFaults`. */
  erpHeldCalls?: ErpHeldCalls;
  /** The simulated ERP itself, changed by a devtools route; absent in production. */
  erpProducts?: ErpProductsRoutesDeps['products'];
  /** Runs a product sync cycle from a devtools route; only in the process that runs the worker. */
  syncProducts?: InventoryDevtoolsRoutesDeps['syncProducts'];
  /** HTTP spans and metrics, and the `/metrics` scrape. */
  telemetry: Pick<Telemetry, 'serviceName' | 'meterProvider' | 'tracerProvider' | 'collectMetrics'>;
  useCases: UseCases;
};

export function createApp({
  logger,
  database,
  cacheHealth,
  queueHealth,
  corsOrigins,
  devtools,
  erpFaults,
  erpHeldCalls,
  erpProducts,
  syncProducts,
  telemetry,
  useCases,
}: AppDeps) {
  const app = new OpenAPIHono({
    // zod validation failures (body, query, params) become a 422 with per-field errors, via onError.
    defaultHook: validationHook,
  });

  // First, so the server span covers the whole request and the logs below carry its trace.
  app.use(httpTelemetry({ ...telemetry, ignorePaths: [METRICS_PATH] }));
  // Before the rest, so a preflight is answered at once and every response (errors too) carries CORS.
  app.use(cors(corsOrigins));
  // Order matters: the context wraps the logger so every log line carries requestId/correlationId.
  app.use(requestContext());
  app.use(requestLogger(logger));
  app.onError(globalErrorHandler(logger));
  app.notFound(notFoundHandler);

  app.openAPIRegistry.register('ProblemDetails', ProblemDetailsSchema);

  registerHealthRoutes(app, { logger, database, cache: cacheHealth, queue: queueHealth });
  registerMetricsRoutes(app, { collectMetrics: telemetry.collectMetrics });

  registerProductRoutes(app, { listProducts: useCases.listProducts });
  registerOrderRoutes(app, { placeOrder: useCases.placeOrder, getOrderStatus: useCases.getOrderStatus });

  // The only place that decides whether development tools exist: every `/devtools` route goes here.
  if (devtools) {
    registerOrderDevtoolsRoutes(app, {
      forceOrderStatus: useCases.forceOrderStatus,
      reconcileOrders: useCases.reconcileOrders,
    });
    if (erpFaults) registerErpDevtoolsRoutes(app, { faults: erpFaults });
    if (erpHeldCalls) registerErpHeldCallsRoutes(app, { heldCalls: erpHeldCalls });
    if (erpProducts) registerErpProductsRoutes(app, { products: erpProducts });
    if (syncProducts) registerInventoryDevtoolsRoutes(app, { syncProducts });
    registerOperationsRoutes(app, useCases.operations);
    registerOrderOpsRoutes(app, useCases.orderOps);
    registerDevtoolsUiRoutes(app);
  }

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
