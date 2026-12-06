import { createDatabase, type Database, migrateDatabase } from '../../src/infra/database/client.js';
import { createLogger } from '../../src/infra/telemetry/logger.js';

/** PGlite em memória, isolado por chamada e já migrado. Feche com `close()` ao fim do teste. */
export async function createTestDatabase(): Promise<Database> {
  const logger = createLogger({ level: 'silent', service: 'test' });
  const database = await createDatabase({ logger });
  await migrateDatabase(database, logger);
  return database;
}

/** Banco que sempre responde ao ping, para testes HTTP que não dependem de dados. */
export const healthyDatabase = { ping: async () => {} };
