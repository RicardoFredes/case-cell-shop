import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database, migrateDatabase } from '../../src/infra/database/client.js';
import { createTestDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

describe('database (PGlite)', () => {
  let database: Database | undefined;
  afterEach(async () => {
    await database?.close();
    database = undefined;
  });

  it('uses in-memory PGlite without DATABASE_URL', async () => {
    const { logger, lines } = createTestLogger();
    database = await createDatabase({ logger });

    expect(database.driver).toBe('pglite');
    expect(lines).toContainEqual(expect.objectContaining({ event: 'db.connected', driver: 'pglite' }));
  });

  it('applies migrations and logs how many were applied', async () => {
    const { logger, lines } = createTestLogger();
    database = await createDatabase({ logger });

    await migrateDatabase(database, logger);

    const result = await database.db.execute(
      sql`select count(*)::int as total from drizzle.__drizzle_migrations`,
    );
    expect(result.rows[0]).toEqual({ total: expect.any(Number) });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'db.migrations_applied' }));
  });

  it('createTestDatabase returns a migrated database isolated per call', async () => {
    const a = await createTestDatabase();
    const b = await createTestDatabase();
    try {
      await a.db.execute(sql`create table isolamento (id int)`);

      await expect(b.db.execute(sql`select * from isolamento`)).rejects.toThrow();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('commits a transaction without errors', async () => {
    database = await createTestDatabase();
    await database.db.execute(sql`create table itens (id int)`);

    await database.db.transaction(async (tx) => {
      await tx.execute(sql`insert into itens values (1), (2)`);
    });

    const result = await database.db.execute(sql`select count(*)::int as total from itens`);
    expect(result.rows[0]).toEqual({ total: 2 });
  });

  it('rolls back everything when the transaction fails', async () => {
    database = await createTestDatabase();
    await database.db.execute(sql`create table itens (id int)`);

    await expect(
      database.db.transaction(async (tx) => {
        await tx.execute(sql`insert into itens values (1)`);
        throw new Error('falha no meio da transação');
      }),
    ).rejects.toThrow('falha no meio da transação');

    const result = await database.db.execute(sql`select count(*)::int as total from itens`);
    expect(result.rows[0]).toEqual({ total: 0 });
  });

  it('ping succeeds while open and fails after close', async () => {
    database = await createTestDatabase();

    await expect(database.ping()).resolves.toBeUndefined();

    await database.close();
    await expect(database.ping()).rejects.toThrow();
    database = undefined;
  });
});

// Roda só quando há um PostgreSQL real disponível (ex.: `make db` + TEST_DATABASE_URL).
describe.runIf(process.env.TEST_DATABASE_URL)('database (PostgreSQL)', () => {
  it('uses the pg driver with DATABASE_URL, applies migrations and answers ping', async () => {
    const { logger } = createTestLogger();
    const database = await createDatabase({ logger, url: process.env.TEST_DATABASE_URL });
    try {
      expect(database.driver).toBe('pg');
      await migrateDatabase(database, logger);
      await expect(database.ping()).resolves.toBeUndefined();
    } finally {
      await database.close();
    }
  });
});
