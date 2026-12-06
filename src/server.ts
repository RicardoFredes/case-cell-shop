import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createInfra, type Infra } from './composition/infra.js';
import { createUseCases } from './composition/use-cases.js';
import { startWorker } from './composition/worker.js';
import { loadConfig } from './config.js';
import { CACHE_STRATEGIES } from './infra/cache/index.js';
import { createLogger } from './infra/telemetry/logger.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });

// Database connected and migrated before opening the port. Any failure here exits the process (fail fast).
let infra: Infra;
try {
  infra = await createInfra(config, logger);
} catch (err) {
  logger.fatal({ event: 'server.boot_failed', err }, 'falha no boot');
  process.exit(1);
}

const useCases = createUseCases({
  logger,
  db: infra.database.db,
  erp: infra.erp,
  erpCatalogTimeoutMs: config.ERP_CATALOG_TIMEOUT_MS,
  erpPricingTimeoutMs: config.ERP_PRICING_TIMEOUT_MS,
  catalogCache: infra.catalogCache,
  // The catalog carries prices, which change often: short strategy.
  catalogCacheStrategy: CACHE_STRATEGIES.short,
});

const app = createApp({
  logger,
  database: infra.database,
  cacheHealth: infra.cacheHealth,
  corsOrigins: config.CORS_ORIGINS,
  useCases,
});

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  logger.info({ event: 'server.started', port: info.port }, 'servidor ouvindo');
});

const worker = startWorker({ infra, useCases, config, logger });

// Failing to bind the port (e.g. EADDRINUSE) becomes a structured log instead of a raw stack trace.
server.on('error', (err) => {
  logger.fatal({ event: 'server.failed', err }, 'falha no servidor HTTP');
  process.exit(1);
});

// Graceful shutdown: stop accepting connections, wait for in-flight ones, close the infrastructure, then exit.
// A safety timeout forces the exit if something hangs.
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ event: 'server.shutdown_started', signal }, 'encerrando');

  const forceExit = setTimeout(() => {
    logger.error({ event: 'server.shutdown_timeout' }, 'timeout no encerramento, forçando saída');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // The relay stops first so no new message enters the queue; infra.close then drains the queue before
  // closing cache and database.
  const workerStopped = worker.stop();
  server.close(async (err) => {
    if (err) logger.error({ event: 'server.shutdown_failed', err }, 'erro ao encerrar o servidor');
    await workerStopped;
    const closed = await infra.close();
    logger.info({ event: 'server.stopped' }, 'servidor encerrado');
    process.exit(err || !closed ? 1 : 0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
