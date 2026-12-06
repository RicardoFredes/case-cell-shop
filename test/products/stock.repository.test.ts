import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infra/database/client.js';
import { DrizzleStockRepository, productStock, seedStock } from '../../src/modules/products/index.js';
import { createTestDatabase } from '../helpers/database.js';

describe('DrizzleStockRepository', () => {
  let database: Database;
  let repository: DrizzleStockRepository;

  beforeEach(async () => {
    database = await createTestDatabase();
    repository = new DrizzleStockRepository(database.db);
    await seedStock(database, [
      { productId: 'a', available: 10 },
      { productId: 'b', available: 0 },
    ]);
  });
  afterEach(() => database.close());

  it('returns availability only for the ids that have a stock row', async () => {
    const availability = await repository.findAvailability(['a', 'b', 'unknown']);

    expect(availability).toEqual(
      new Map([
        ['a', 10],
        ['b', 0],
      ]),
    );
  });

  it('returns an empty map for an empty id list', async () => {
    expect(await repository.findAvailability([])).toEqual(new Map());
  });

  it('rejects negative stock at the database level (check constraint)', async () => {
    await expect(
      database.db.insert(productStock).values({ productId: 'neg', available: -1 }),
    ).rejects.toThrow();
  });
});

describe('seedStock', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  it('is idempotent and never overwrites a quantity that already changed (sold stock is not restored)', async () => {
    const repository = new DrizzleStockRepository(database.db);
    expect(await seedStock(database, [{ productId: 'a', available: 50 }])).toBe(1);
    await database.db.update(productStock).set({ available: 7 });

    const inserted = await seedStock(database, [
      { productId: 'a', available: 50 },
      { productId: 'b', available: 3 },
    ]);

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
