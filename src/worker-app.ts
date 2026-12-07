import { OpenAPIHono } from '@hono/zod-openapi';
import { registerErpDevtoolsRoutes } from './infra/erp/http/erp-faults.routes.js';
import { registerErpHeldCallsRoutes } from './infra/erp/http/erp-held-calls.routes.js';
import type { ErpFaultSettings, ErpHeldCalls } from './infra/erp/index.js';
import type { Logger } from './infra/telemetry/logger.js';
import type { Telemetry } from './infra/telemetry/telemetry.js';
import { type HealthDeps, registerHealthRoutes } from './shared/http/health.routes.js';
import { registerMetricsRoutes } from './shared/http/metrics.routes.js';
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
  telemetry: Pick<Telemetry, 'collectMetrics'>;
};

/**
 * HTTP of the worker process: no public route, only what the infrastructure and development need. The ERP
 * devtools live here because the simulated ERP faults only affect the process that makes the calls, and
 * invoicing and reconciliation run in this one.
 */
export function createWorkerApp({
  logger,
  database,
  cacheHealth,
  queueHealth,
  devtools,
  erpFaults,
  erpHeldCalls,
  telemetry,
}: WorkerAppDeps) {
  const app = new OpenAPIHono({ defaultHook: validationHook });
  app.use(requestContext());
  app.use(requestLogger(logger));
  app.onError(globalErrorHandler(logger));
  app.notFound(notFoundHandler);

  registerHealthRoutes(app, { logger, database, cache: cacheHealth, queue: queueHealth });
  registerMetricsRoutes(app, { collectMetrics: telemetry.collectMetrics });

  if (devtools) {
    if (erpFaults) registerErpDevtoolsRoutes(app, { faults: erpFaults });
    if (erpHeldCalls) registerErpHeldCallsRoutes(app, { heldCalls: erpHeldCalls });
  }

  return app;
}
