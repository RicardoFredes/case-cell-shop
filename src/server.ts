import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = createApp();

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.info(`servidor ouvindo na porta ${info.port}`);
});

// Graceful shutdown: para de aceitar conexões, espera as em andamento e força a saída após o timeout.
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`sinal ${signal} recebido, encerrando`);

  const forceExit = setTimeout(() => {
    console.error('timeout no encerramento, forçando saída');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  server.close((err) => {
    if (err) {
      console.error('erro ao encerrar o servidor', err);
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
