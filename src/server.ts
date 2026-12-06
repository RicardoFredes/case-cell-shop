import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './infra/telemetry/logger.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });
const app = createApp({ logger });

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  logger.info({ event: 'server.started', port: info.port }, 'servidor ouvindo');
});

// Falha ao abrir a porta (ex.: EADDRINUSE) vira log estruturado em vez de stack trace cru.
server.on('error', (err) => {
  logger.fatal({ event: 'server.failed', err }, 'falha no servidor HTTP');
  process.exit(1);
});

// Graceful shutdown: para de aceitar conexões, espera as em andamento e força a saída após o timeout.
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

  server.close((err) => {
    if (err) {
      logger.error({ event: 'server.shutdown_failed', err }, 'erro ao encerrar o servidor');
      process.exit(1);
    }
    logger.info({ event: 'server.stopped' }, 'servidor encerrado');
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
