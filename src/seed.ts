import { loadConfig } from './config.js';
import { createDatabase, migrateDatabase } from './infra/database/client.js';
import { CATALOG_SEED } from './infra/erp/index.js';
import { createLogger } from './infra/telemetry/logger.js';
import { buildStockSeed, seedStock } from './modules/inventory/index.js';

// Composition root da seed de demonstração (`make seed` / `pnpm db:seed`). Só para PostgreSQL: com PGlite
// em memória o banco vive dentro do processo da API, e quem semeia é o próprio server.ts.
const config = loadConfig();
const logger = createLogger({ level: config.LOG_LEVEL, service: config.OTEL_SERVICE_NAME });

if (!config.DATABASE_URL) {
  logger.fatal(
    { event: 'db.seed_failed', reason: 'missing_database_url' },
    'sem DATABASE_URL não há o que semear: o PGlite em memória vive dentro da API, que já semeia ao subir. ' +
      'Para PostgreSQL, rode `make db` e defina DATABASE_URL no .env',
  );
  process.exit(1);
}

const database = await createDatabase({
  logger,
  url: config.DATABASE_URL,
  connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  pingTimeoutMs: config.DB_PING_TIMEOUT_MS,
});
try {
  await migrateDatabase(database, logger);
  const inserted = await seedStock(database, buildStockSeed(CATALOG_SEED));
  logger.info({ event: 'db.seeded', table: 'product_stock', inserted }, 'estoque de demonstração aplicado');
} catch (err) {
  logger.fatal({ event: 'db.seed_failed', err }, 'falha ao semear o banco');
  process.exitCode = 1;
} finally {
  await database.close();
}
