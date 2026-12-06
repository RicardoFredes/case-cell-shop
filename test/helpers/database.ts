import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { createLogger } from '@/infra/telemetry/logger.js';

/** In-memory PGlite, isolated per call and already migrated. Close it with `close()` when the test ends. */
export async function createTestDatabase(): Promise<Database> {
  const logger = createLogger({ level: 'silent', service: 'test' });
  const database = await createDatabase({ logger });
  await migrateDatabase(database, logger);
  return database;
}

/**
 * A fresh PostgreSQL database on the server of `baseUrl`, migrated, and dropped on `close()`. Test files run
 * in parallel: sharing one database, a file cleaning its tables would wipe rows another file is asserting
 * on.
 */
export async function createPostgresTestDatabase(
  baseUrl: string,
  options: { poolMax?: number } = {},
): Promise<Database> {
  const name = `app_test_${randomUUID().replaceAll('-', '')}`;
  await withAdminClient(baseUrl, (client) => client.query(`create database ${name}`));
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;

  const logger = createLogger({ level: 'silent', service: 'test' });
  const database = await createDatabase({
    logger,
    url: url.toString(),
    poolMax: options.poolMax,
    connectionTimeoutMs: 10_000,
  });
  await migrateDatabase(database, logger);
  return {
    ...database,
    close: async () => {
      await database.close();
      await withAdminClient(baseUrl, (client) =>
        client.query(`drop database if exists ${name} with (force)`),
      );
    },
  };
}

async function withAdminClient(url: string, run: (client: pg.Client) => Promise<unknown>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}

/** Database that always answers the ping, for HTTP tests that do not depend on data. */
export const healthyDatabase = { driver: 'pglite' as const, ping: async () => {} };
