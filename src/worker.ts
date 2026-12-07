import { serve } from '@hono/node-server';
import { createInfra, type Infra } from './composition/infra.js';
import { createUseCases, useCasesDepsFrom } from './composition/use-cases.js';
import { startWorker } from './composition/worker.js';
import { loadConfig } from './config.js';
import { createLogger } from './infra/telemetry/logger.js';
import { createWorkerApp } from './worker-app.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });

// The in-memory queue and the in-memory PGlite do not cross processes: a worker without both URLs would
// consume nothing the API publishes and read none of its orders.
const missing = (['RABBITMQ_URL', 'DATABASE_URL'] as const).filter((name) => !config[name]);
if (missing.length > 0) {
  logger.fatal({ event: 'worker.boot_failed', missing }, `worker exige ${missing.join(' e ')}`);
  process.exit(1);
}

// No migrations here: the API applies them, so worker replicas never race to migrate.
let infra: Infra;
try {
  infra = await createInfra(config, logger, { migrate: false });
} catch (err) {
  logger.fatal({ event: 'worker.boot_failed', err }, 'falha no boot do worker');
  process.exit(1);
}

// The database gauges stay with the API: two processes reporting them would double every panel's series.
const useCases = createUseCases(useCasesDepsFrom({ config, infra, logger }), { databaseGauges: false });

const app = createWorkerApp({
  logger,
  database: infra.database,
  cacheHealth: infra.cacheHealth,
  queueHealth: infra.queueHealth,
  devtools: config.NODE_ENV !== 'production',
  erpFaults: infra.erpFaults,
  erpHeldCalls: infra.erpHeldCalls,
  erpProducts: infra.erpProducts,
  syncProducts: useCases.syncProducts,
  telemetry: infra.telemetry,
});

const server = serve({ fetch: app.fetch, port: config.WORKER_PORT }, (info) => {
  logger.info({ event: 'worker.http_started', port: info.port }, 'HTTP do worker ouvindo');
});

const worker = startWorker({ infra, useCases, config, logger });

server.on('error', (err) => {
  logger.fatal({ event: 'worker.http_failed', err }, 'falha no HTTP do worker');
  process.exit(1);
});

// Same order as the API: the relay and the reconciliation stop first, then the queue waits for the
// handlers in progress (infra.close), and only then cache and database close.
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ event: 'worker.shutdown_started', signal }, 'encerrando o worker');

  const forceExit = setTimeout(() => {
    logger.error({ event: 'worker.shutdown_timeout' }, 'timeout no encerramento do worker, forçando saída');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  const workerStopped = worker.stop();
  server.close(async (err) => {
    if (err) logger.error({ event: 'worker.shutdown_failed', err }, 'erro ao encerrar o HTTP do worker');
    await workerStopped;
    const closed = await infra.close();
    logger.info({ event: 'worker.stopped' }, 'worker encerrado');
    process.exit(err || !closed ? 1 : 0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
