import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { createLogger } from '@/infra/telemetry/logger.js';

/** In-memory PGlite, isolated per call and already migrated. Close it with `close()` when the test ends. */
export async function createTestDatabase(): Promise<Database> {
  const logger = createLogger({ level: 'silent', service: 'test' });
  const database = await createDatabase({ logger });
  await migrateDatabase(database, logger);
  return database;
}

/** Database that always answers the ping, for HTTP tests that do not depend on data. */
export const healthyDatabase = { driver: 'pglite' as const, ping: async () => {} };
