import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import { withTimeout } from '../../shared/async/with-timeout.js';
import type { Logger } from '../telemetry/logger.js';
import * as schema from './schema.js';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

// Resultado comum aos dois drivers: só `rows`. Evita depender de campos que só um deles tem
// (`rowCount` no pg, `affectedRows` no PGlite).
type Rows<TRow> = { rows: TRow[] };
interface AppQueryResultHKT extends PgQueryResultHKT {
  type: Rows<this['row']>;
}

/** Instância Drizzle usada pelos repositórios, igual para PostgreSQL (`pg`) e PGlite. */
export type AppDatabase = PgDatabase<AppQueryResultHKT, typeof schema>;

export type Database = {
  db: AppDatabase;
  driver: 'pg' | 'pglite';
  /** `select 1` com timeout; rejeita se o banco não responder. */
  ping(): Promise<void>;
  /** Aplica as migrations pendentes (prefira `migrateDatabase`, que também loga). */
  migrate(): Promise<void>;
  close(): Promise<void>;
};

type DatabaseOptions = {
  logger: Logger;
  /** URL `postgres://`. Sem ela, usa PGlite em memória. */
  url?: string;
  poolMax?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  pingTimeoutMs?: number;
};

type Connection = Pick<Database, 'db' | 'driver' | 'migrate'> & { closeClient(): Promise<void> };

function connect(options: DatabaseOptions): Connection {
  if (!options.url) {
    const client = new PGlite();
    const db = drizzlePglite(client, { schema });
    return {
      db,
      driver: 'pglite',
      // O migrator de cada driver exige a instância concreta, por isso é amarrado aqui.
      migrate: () => migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER }),
      closeClient: () => client.close(),
    };
  }

  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 2_000,
    statement_timeout: options.statementTimeoutMs ?? 5_000,
  });
  // Conexão ociosa que cai (ex.: Postgres reiniciou) emite erro no pool; sem listener, derruba o processo.
  pool.on('error', (err) => options.logger.error({ event: 'db.pool_error', err }, 'erro em conexão ociosa'));
  const db = drizzlePg(pool, { schema });
  return {
    db,
    driver: 'pg',
    migrate: () => migratePg(db, { migrationsFolder: MIGRATIONS_FOLDER }),
    closeClient: () => pool.end(),
  };
}

/** Conecta ao banco (PostgreSQL ou PGlite) e valida a conexão antes de devolver (fail fast no boot). */
export async function createDatabase(options: DatabaseOptions): Promise<Database> {
  const { db, driver, migrate, closeClient } = connect(options);
  const pingTimeoutMs = options.pingTimeoutMs ?? 1_000;

  let closed = false;
  const database: Database = {
    db,
    driver,
    migrate,
    async ping() {
      if (closed) throw new Error('banco de dados fechado');
      await withTimeout(() => db.execute(sql`select 1`), { ms: pingTimeoutMs, operation: 'db.ping' });
    },
    async close() {
      if (closed) return;
      closed = true;
      await closeClient();
      options.logger.info({ event: 'db.closed', driver }, 'banco de dados fechado');
    },
  };

  try {
    await database.ping();
  } catch (err) {
    options.logger.error({ event: 'db.connection_failed', driver, err }, 'falha ao conectar no banco');
    await closeClient();
    throw err;
  }
  options.logger.info({ event: 'db.connected', driver }, 'banco de dados conectado');
  return database;
}

/** Aplica as migrations pendentes de `src/infra/database/migrations`. */
export async function migrateDatabase(database: Database, logger: Logger): Promise<void> {
  await database.migrate();

  const result = await database.db.execute<{ total: number }>(
    sql`select count(*)::int as total from drizzle.__drizzle_migrations`,
  );
  logger.info(
    { event: 'db.migrations_applied', driver: database.driver, total: result.rows[0]?.total ?? 0 },
    'migrations aplicadas',
  );
}
