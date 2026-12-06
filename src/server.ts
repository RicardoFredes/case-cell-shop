import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createUseCases } from './composition/use-cases.js';
import { loadConfig } from './config.js';
import { CACHE_STRATEGIES, type Cache, createRedisCache, MemoryCache } from './infra/cache/index.js';
import { createDatabase, type Database, migrateDatabase } from './infra/database/client.js';
import { CATALOG_SEED, FakeErpService } from './infra/erp/index.js';
import { createLogger } from './infra/telemetry/logger.js';
import { buildStockSeed, seedStock } from './modules/inventory/index.js';

const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });

// Database connected and migrated before opening the port. Any failure here exits the process (fail fast).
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
  // In-memory PGlite starts empty and no external command can reach it, so this is the only case where the
  // API seeds on boot. With PostgreSQL (including production) the API never inserts data on boot; the demo uses `make seed`.
  if (database.driver === 'pglite') {
    const inserted = await seedStock(database, buildStockSeed(CATALOG_SEED));
    logger.info({ event: 'db.seeded', table: 'product_stock', inserted }, 'estoque de demonstração aplicado');
  }
} catch (err) {
  logger.fatal({ event: 'server.boot_failed', err }, 'falha no boot');
  process.exit(1);
}

// Redis when configured (shared between instances); the in-memory cache serves dev and a single instance.
let catalogCache: Cache;
let closeCache = async () => {};
if (config.REDIS_URL) {
  const redis = createRedisCache({
    url: config.REDIS_URL,
    commandTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    logger,
  });
  catalogCache = redis.cache;
  closeCache = redis.close;
} else {
  catalogCache = new MemoryCache({ maxEntries: config.CATALOG_CACHE_MAX_ENTRIES });
}
logger.info({ event: 'cache.selected', driver: config.REDIS_URL ? 'redis' : 'memory' }, 'cache da vitrine');

// TODO: swap for the real ERP client once it exists; use cases depend only on the ErpService contract.
const erp = new FakeErpService();

const useCases = createUseCases({
  logger,
  db: database.db,
  erp,
  erpCatalogTimeoutMs: config.ERP_CATALOG_TIMEOUT_MS,
  erpPricingTimeoutMs: config.ERP_PRICING_TIMEOUT_MS,
  catalogCache,
  // The catalog carries prices, which change often: short strategy.
  catalogCacheStrategy: CACHE_STRATEGIES.short,
});

const app = createApp({ logger, database, useCases });

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  logger.info({ event: 'server.started', port: info.port }, 'servidor ouvindo');
});

// Failing to bind the port (e.g. EADDRINUSE) becomes a structured log instead of a raw stack trace.
server.on('error', (err) => {
  logger.fatal({ event: 'server.failed', err }, 'falha no servidor HTTP');
  process.exit(1);
});

// Graceful shutdown: stop accepting connections, wait for in-flight ones, close the database, then exit.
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

  server.close(async (err) => {
    if (err) logger.error({ event: 'server.shutdown_failed', err }, 'erro ao encerrar o servidor');
    try {
      await database.close();
    } catch (dbErr) {
      logger.error({ event: 'db.close_failed', err: dbErr }, 'erro ao fechar o banco');
      process.exit(1);
    }
    try {
      await closeCache();
    } catch (cacheErr) {
      logger.warn({ event: 'cache.close_failed', err: cacheErr }, 'erro ao fechar o cache');
    }
    logger.info({ event: 'server.stopped' }, 'servidor encerrado');
    process.exit(err ? 1 : 0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
