import { OpenAPIHono } from '@hono/zod-openapi';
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
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { registerMetricsRoutes } from './shared/http/metrics.routes.js';
import { cors } from './shared/http/middlewares/cors.js';
import { globalErrorHandler, notFoundHandler } from './shared/http/middlewares/error-handler.js';
import { requestContext } from './shared/http/middlewares/request-context.js';
import { requestLogger } from './shared/http/middlewares/request-logger.js';
import { validationHook } from './shared/http/validation-hook.js';

export type WorkerAppDeps = {
  logger: Logger;
  database: HealthDeps['database'];
  cacheHealth: HealthDeps['cache'];
  queueHealth?: HealthDeps['queue'];
  /** Registers the ERP devtools routes. Never `true` in production. */
  devtools: boolean;
  erpFaults?: ErpFaultSettings;
  erpHeldCalls?: ErpHeldCalls;
  /** The simulated ERP itself, changed by a devtools route; absent in production. */
  erpProducts?: ErpProductsRoutesDeps['products'];
  /** Runs a product sync cycle from a devtools route. */
  syncProducts?: InventoryDevtoolsRoutesDeps['syncProducts'];
  telemetry: Pick<Telemetry, 'collectMetrics'>;
};

/**
 * HTTP of the worker process: no public route, only what the infrastructure and development need. The ERP
 * devtools live here because the simulated ERP only exists inside the process that makes the calls, and
 * invoicing, reconciliation and the product sync run in this one.
 */
export function createWorkerApp({
  logger,
  database,
  cacheHealth,
  queueHealth,
  devtools,
  erpFaults,
  erpHeldCalls,
  erpProducts,
  syncProducts,
  telemetry,
}: WorkerAppDeps) {
  const app = new OpenAPIHono({ defaultHook: validationHook });
  // The simulation panel is served by the API, on another port: the browser needs CORS to reach these routes.
  if (devtools) app.use(cors(['*'], { methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }));
  app.use(requestContext());
  app.use(requestLogger(logger));
  app.onError(globalErrorHandler(logger));
  app.notFound(notFoundHandler);

  registerHealthRoutes(app, { logger, database, cache: cacheHealth, queue: queueHealth });
  registerMetricsRoutes(app, { collectMetrics: telemetry.collectMetrics });

  if (devtools) {
    if (erpFaults) registerErpDevtoolsRoutes(app, { faults: erpFaults });
    if (erpHeldCalls) registerErpHeldCallsRoutes(app, { heldCalls: erpHeldCalls });
    if (erpProducts) registerErpProductsRoutes(app, { products: erpProducts });
    if (syncProducts) registerInventoryDevtoolsRoutes(app, { syncProducts });
  }

  return app;
}
