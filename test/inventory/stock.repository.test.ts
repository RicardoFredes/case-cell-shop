import { createTestDatabase } from '@test/helpers/database.js';
import { makeErpProduct } from '@test/helpers/erp-product.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import {
  DrizzleStockRepository,
  productStock,
  type StockSeedEntry,
  seedStock,
} from '@/modules/inventory/index.js';

const makeStockEntries = (): StockSeedEntry[] => [
  { productId: 'a', onHand: 10 },
  { productId: 'b', onHand: 0 },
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
    const promise = database.db.insert(productStock).values({ productId: 'neg', onHand: -1 });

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

describe('DrizzleStockRepository mirror', () => {
  let database: Database;

  const T0 = '2026-12-01T00:00:00.000Z';
  const T1 = '2026-12-02T00:00:00.000Z';

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  /** Product `a` mirrored from the ERP at T1, with 4 of its 10 units reserved. */
  const makeSut = async () => {
    const sut = new DrizzleStockRepository(database.db);
    await sut.applyErpProducts([
      makeErpProduct({ id: 'a', stockOnHand: 10, priceCents: 4990, updatedAt: T1 }),
    ]);
    await database.db.update(productStock).set({ reserved: 4 });
    return { sut };
  };

  const rowOf = async (productId: string) => {
    const [row] = await database.db
      .select({
        onHand: productStock.onHand,
        reserved: productStock.reserved,
        unitPriceCents: productStock.unitPriceCents,
      })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row;
  };

  describe('business rules', () => {
    it('ignores an ERP version older than the one stored', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      const result = await sut.applyErpProducts([
        makeErpProduct({ id: 'a', stockOnHand: 99, priceCents: 100, updatedAt: T0 }),
      ]);

      // Assert
      expect(result).toEqual({ applied: 0, oversold: [] });
      expect(await rowOf('a')).toEqual({ onHand: 10, reserved: 4, unitPriceCents: 4990 });
    });

    it('never touches the reservations', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      await sut.applyErpProducts([makeErpProduct({ id: 'a', stockOnHand: 50, updatedAt: T1 })]);

      // Assert
      expect(await rowOf('a')).toMatchObject({ onHand: 50, reserved: 4 });
    });

    it('reports a product left with less stock on hand than what is reserved, and sells none of it', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      const result = await sut.applyErpProducts([makeErpProduct({ id: 'a', stockOnHand: 3, updatedAt: T1 })]);

      // Assert
      expect(result).toEqual({ applied: 1, oversold: ['a'] });
      expect(await sut.findAvailability(['a'])).toEqual(new Map([['a', 0]]));
    });

    it('says the prices are stale until a sync succeeds, and again once the last one is too old', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      const neverSynced = await sut.findPrices(['a'], 60_000);
      await sut.markSynced();
      const justSynced = await sut.findPrices(['a'], 60_000);
      const tooOld = await sut.findPrices(['a'], -1);

      // Assert
      expect(neverSynced.stale).toBe(true);
      expect(justSynced.stale).toBe(false);
      expect(tooOld.stale).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('applies an ERP version with the same updatedAt, correcting a value changed locally', async () => {
      // Arrange
      const { sut } = await makeSut();
      await database.db.update(productStock).set({ onHand: 8 });

      // Act
      const result = await sut.applyErpProducts([
        makeErpProduct({ id: 'a', stockOnHand: 10, updatedAt: T1 }),
      ]);

      // Assert
      expect(result.applied).toBe(1);
      expect(await rowOf('a')).toMatchObject({ onHand: 10 });
    });

    it('counts nothing when the same products are applied twice', async () => {
      // Arrange
      const { sut } = await makeSut();
      const products = [makeErpProduct({ id: 'a', stockOnHand: 10, priceCents: 4990, updatedAt: T1 })];

      // Act
      const result = await sut.applyErpProducts(products);

      // Assert
      expect(result).toEqual({ applied: 0, oversold: [] });
    });

    it('leaves out of the prices a product with no row or no price', async () => {
      // Arrange
      const { sut } = await makeSut();
      await seedStock(database, [{ productId: 'sem-preco', onHand: 5 }]);

      // Act
      const { prices } = await sut.findPrices(['a', 'sem-preco', 'desconhecido'], 60_000);

      // Assert
      expect(prices).toEqual(new Map([['a', 4990]]));
    });

    it('has no sync age and no latest ERP timestamp on an empty mirror', async () => {
      // Arrange
      const sut = new DrizzleStockRepository(database.db);

      // Act
      const [ageMs, latest] = await Promise.all([sut.syncAgeMs(), sut.latestErpUpdatedAt()]);

      // Assert
      expect(ageMs).toBeNull();
      expect(latest).toBeNull();
    });
  });

  describe('happy path', () => {
    it('creates the row of a product the mirror did not have', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      const result = await sut.applyErpProducts([
        makeErpProduct({ id: 'novo', stockOnHand: 7, priceCents: 1990, updatedAt: T0 }),
      ]);

      // Assert
      expect(result).toEqual({ applied: 1, oversold: [] });
      expect(await rowOf('novo')).toEqual({ onHand: 7, reserved: 0, unitPriceCents: 1990 });
    });

    it('returns the newest ERP timestamp in the mirror and the age of the last sync', async () => {
      // Arrange
      const { sut } = await makeSut();
      await sut.applyErpProducts([makeErpProduct({ id: 'b', updatedAt: T0 })]);
      await sut.markSynced();

      // Act
      const [ageMs, latest] = await Promise.all([sut.syncAgeMs(), sut.latestErpUpdatedAt()]);

      // Assert
      expect(latest).toBe(T1);
      expect(ageMs).toBeGreaterThanOrEqual(0);
      expect(ageMs).toBeLessThan(60_000);
    });

    it('shows what can be sold as on_hand minus reserved', async () => {
      // Arrange
      const { sut } = await makeSut();

      // Act
      const availability = await sut.findAvailability(['a']);

      // Assert
      expect(availability).toEqual(new Map([['a', 6]]));
    });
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
    const firstRun = await seedStock(database, [{ productId: 'a', onHand: 50 }]);
    await database.db.update(productStock).set({ onHand: 7 });

    // Act
    const inserted = await seedStock(database, [
      { productId: 'a', onHand: 50 },
      { productId: 'b', onHand: 3 },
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
