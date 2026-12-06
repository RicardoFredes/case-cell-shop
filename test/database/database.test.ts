import { sql } from 'drizzle-orm';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createDatabase, migrateDatabase } from '../../src/infra/database/client.js';
import { createTestDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

/** In-memory PGlite database (no `url`), closed automatically when the test ends. */
async function makeSut() {
  const { logger, lines } = createTestLogger();
  const database = await createDatabase({ logger });
  onTestFinished(() => database.close());
  return { database, logger, lines };
}

/** Already-migrated PGlite, closed when the test ends. */
async function makeMigratedDatabase() {
  const database = await createTestDatabase();
  onTestFinished(() => database.close());
  return database;
}

describe('database (PGlite)', () => {
  it('rolls back everything when the transaction fails', async () => {
    // Arrange
    const database = await makeMigratedDatabase();
    await database.db.execute(sql`create table itens (id int)`);

    // Act
    const transaction = database.db.transaction(async (tx) => {
      await tx.execute(sql`insert into itens values (1)`);
      throw new Error('falha no meio da transação');
    });

    // Assert
    await expect(transaction).rejects.toThrow('falha no meio da transação');
    const result = await database.db.execute(sql`select count(*)::int as total from itens`);
    expect(result.rows[0]).toEqual({ total: 0 });
  });

  it('ping succeeds while open and fails after close', async () => {
    // Arrange
    const database = await createTestDatabase();
    await expect(database.ping()).resolves.toBeUndefined();

    // Act
    await database.close();

    // Assert
    await expect(database.ping()).rejects.toThrow();
  });

  it('createTestDatabase returns a migrated database isolated per call', async () => {
    // Arrange
    const a = await makeMigratedDatabase();
    const b = await makeMigratedDatabase();

    // Act
    await a.db.execute(sql`create table isolamento (id int)`);

    // Assert
    await expect(b.db.execute(sql`select * from isolamento`)).rejects.toThrow();
  });

  it('uses in-memory PGlite without DATABASE_URL', async () => {
    // Act
    const { database, lines } = await makeSut();

    // Assert
    expect(database.driver).toBe('pglite');
    expect(lines).toContainEqual(expect.objectContaining({ event: 'db.connected', driver: 'pglite' }));
  });

  it('applies migrations and logs how many were applied', async () => {
    // Arrange
    const { database, logger, lines } = await makeSut();

    // Act
    await migrateDatabase(database, logger);

    // Assert
    const result = await database.db.execute(
      sql`select count(*)::int as total from drizzle.__drizzle_migrations`,
    );
    expect(result.rows[0]).toEqual({ total: expect.any(Number) });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'db.migrations_applied' }));
  });

  it('commits a transaction without errors', async () => {
    // Arrange
    const database = await makeMigratedDatabase();
    await database.db.execute(sql`create table itens (id int)`);

    // Act
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`insert into itens values (1), (2)`);
    });

    // Assert
    const result = await database.db.execute(sql`select count(*)::int as total from itens`);
    expect(result.rows[0]).toEqual({ total: 2 });
  });
});

// Runs only when a real PostgreSQL is available (e.g. `make db` + TEST_DATABASE_URL).
describe.runIf(process.env.TEST_DATABASE_URL)('database (PostgreSQL)', () => {
  it('uses the pg driver with DATABASE_URL, applies migrations and answers ping', async () => {
    // Arrange
    const { logger } = createTestLogger();
    const database = await createDatabase({ logger, url: process.env.TEST_DATABASE_URL });
    onTestFinished(() => database.close());

    // Act
    await migrateDatabase(database, logger);

    // Assert
    expect(database.driver).toBe('pg');
    await expect(database.ping()).resolves.toBeUndefined();
  });
});
