import { seedDemoStock } from './composition/demo-seed.js';
import { loadConfig } from './config.js';
import { createDatabase, migrateDatabase } from './infra/database/client.js';
import { createLogger } from './infra/telemetry/logger.js';

// Composition root for the demo seed (`make seed` / `pnpm db:seed`). PostgreSQL only: in-memory PGlite
// lives inside the API process, so createInfra seeds it on boot.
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
  await seedDemoStock(database, logger);
} catch (err) {
  logger.fatal({ event: 'db.seed_failed', err }, 'falha ao semear o banco');
  process.exitCode = 1;
} finally {
  await database.close();
}
