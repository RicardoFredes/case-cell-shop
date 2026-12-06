import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infra/database/client.js';
import {
  DrizzleStockRepository,
  productStock,
  type StockSeedEntry,
  seedStock,
} from '../../src/modules/inventory/index.js';
import { createTestDatabase } from '../helpers/database.js';

const makeStockEntries = (): StockSeedEntry[] => [
  { productId: 'a', available: 10 },
  { productId: 'b', available: 0 },
];

describe('DrizzleStockRepository', () => {
  let database: Database;

  type SutTypes = { sut: DrizzleStockRepository };

  const makeSut = async (): Promise<SutTypes> => {
    await seedStock(database, makeStockEntries());
    return { sut: new DrizzleStockRepository(database.db) };
  };

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  it('rejects negative stock at the database level (check constraint)', async () => {
    // Arrange
    await makeSut();

    // Act
    const promise = database.db.insert(productStock).values({ productId: 'neg', available: -1 });

    // Assert
    await expect(promise).rejects.toThrow();
  });

  it('returns an empty map for an empty id list', async () => {
    // Arrange
    const { sut } = await makeSut();

    // Act
    const availability = await sut.findAvailability([]);

    // Assert
    expect(availability).toEqual(new Map());
  });

  it('returns availability only for the ids that have a stock row', async () => {
    // Arrange
    const { sut } = await makeSut();

    // Act
    const availability = await sut.findAvailability(['a', 'b', 'unknown']);

    // Assert
    expect(availability).toEqual(
      new Map([
        ['a', 10],
        ['b', 0],
      ]),
    );
  });
});

describe('seedStock', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  it('is idempotent and never overwrites a quantity that already changed (sold stock is not restored)', async () => {
    // Arrange
    const repository = new DrizzleStockRepository(database.db);
    const firstRun = await seedStock(database, [{ productId: 'a', available: 50 }]);
    await database.db.update(productStock).set({ available: 7 });

    // Act
    const inserted = await seedStock(database, [
      { productId: 'a', available: 50 },
      { productId: 'b', available: 3 },
    ]);

    // Assert
    expect(firstRun).toBe(1);
    expect(inserted).toBe(1);
    expect(await database.db.select().from(productStock)).toHaveLength(2);
    expect(await repository.findAvailability(['a', 'b'])).toEqual(
      new Map([
        ['a', 7],
        ['b', 3],
      ]),
    );
  });
});
