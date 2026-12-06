import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase, type Database, migrateDatabase } from './infra/database/client.js';
import { CATALOG_SEED, FakeErpService } from './infra/erp/index.js';
import { createLogger } from './infra/telemetry/logger.js';
import { buildStockSeed, seedStock } from './modules/inventory/index.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });

// Boot: banco conectado e migrado antes de abrir a porta. Falha aqui encerra o processo (fail fast).
let database: Database;
try {
  database = await createDatabase({
    logger,
    url: config.DATABASE_URL,
    poolMax: config.DB_POOL_MAX,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    pingTimeoutMs: config.DB_PING_TIMEOUT_MS,
  });
  await migrateDatabase(database, logger);
  // PGlite em memória nasce vazio e nenhum comando externo o alcança: só aqui a API semeia ao subir.
  // Com PostgreSQL (inclusive produção) a API nunca insere dados no boot; a demo usa `make seed`.
  if (database.driver === 'pglite') {
    const inserted = await seedStock(database, buildStockSeed(CATALOG_SEED));
    logger.info({ event: 'db.seeded', table: 'product_stock', inserted }, 'estoque de demonstração aplicado');
  }
} catch (err) {
  logger.fatal({ event: 'server.boot_failed', err }, 'falha no boot');
  process.exit(1);
}

// TODO: trocar pelo cliente do ERP real quando houver; casos de uso dependem só do contrato ErpService.
const erp = new FakeErpService();

const app = createApp({
  logger,
  database,
  erp,
  erpCatalogTimeoutMs: config.ERP_CATALOG_TIMEOUT_MS,
  erpPricingTimeoutMs: config.ERP_PRICING_TIMEOUT_MS,
});

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  logger.info({ event: 'server.started', port: info.port }, 'servidor ouvindo');
});

// Falha ao abrir a porta (ex.: EADDRINUSE) vira log estruturado em vez de stack trace cru.
server.on('error', (err) => {
  logger.fatal({ event: 'server.failed', err }, 'falha no servidor HTTP');
  process.exit(1);
});

// Graceful shutdown: para de aceitar conexões, espera as em andamento, fecha o banco e só então sai.
// Um timeout de segurança força a saída se algo travar.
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

  server.close(async (err) => {
    if (err) logger.error({ event: 'server.shutdown_failed', err }, 'erro ao encerrar o servidor');
    try {
      await database.close();
    } catch (dbErr) {
      logger.error({ event: 'db.close_failed', err: dbErr }, 'erro ao fechar o banco');
      process.exit(1);
    }
    logger.info({ event: 'server.stopped' }, 'servidor encerrado');
    process.exit(err ? 1 : 0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
