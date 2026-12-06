import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/infra/database/client.js';
import { productStock, seedStock } from '../../src/modules/inventory/index.js';
import {
  DrizzleOrderRepository,
  type NewOrder,
  OutOfStockError,
  orderItems,
  orders,
} from '../../src/modules/orders/index.js';
import { createTestDatabase } from '../helpers/database.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

// Pedido padrão: 2 × a (R$ 49,90) + 1 × b (R$ 89,90).
const makeNewOrder = (overrides: Partial<NewOrder> = {}): NewOrder => ({
  orderId: ORDER_ID,
  totalCents: 18970,
  currency: 'BRL',
  items: [
    { productId: 'a', quantity: 2, unitPriceCents: 4990 },
    { productId: 'b', quantity: 1, unitPriceCents: 8990 },
  ],
  ...overrides,
});

describe('DrizzleOrderRepository', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: 'a', available: 10 },
      { productId: 'b', available: 1 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleOrderRepository(database.db) });

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: productStock.available })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  const countOrders = async () => (await database.db.select().from(orders)).length;

  describe('business rules', () => {
    it('rejects an item without enough stock and reserves nothing from the other items', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
          { productId: 'b', quantity: 2, unitPriceCents: 8990 },
        ],
      });

      // Act
      const promise = sut.placeOrder(order);

      // Assert
      await expect(promise).rejects.toBeInstanceOf(OutOfStockError);
      await expect(promise).rejects.toMatchObject({ unavailable: [{ index: 1, productId: 'b' }] });
      expect(await availableOf('a')).toBe(10);
      expect(await availableOf('b')).toBe(1);
      expect(await countOrders()).toBe(0);
      expect(await database.db.select().from(orderItems)).toHaveLength(0);
    });

    it('treats a product without a stock row as out of stock', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [{ productId: 'sem-estoque', quantity: 1, unitPriceCents: 1000 }],
      });

      // Act
      const promise = sut.placeOrder(order);

      // Assert
      await expect(promise).rejects.toMatchObject({ unavailable: [{ index: 0, productId: 'sem-estoque' }] });
      expect(await countOrders()).toBe(0);
    });
  });

  describe('edge cases', () => {
    it('reserves the exact remaining stock down to zero', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [{ productId: 'b', quantity: 1, unitPriceCents: 8990 }],
        totalCents: 8990,
      });

      // Act
      await sut.placeOrder(order);

      // Assert
      expect(await availableOf('b')).toBe(0);
    });

    it('reserves items in any request order (sorting is internal)', async () => {
      // Arrange
      const { sut } = makeSut();
      const order = makeNewOrder({
        items: [
          { productId: 'b', quantity: 1, unitPriceCents: 8990 },
          { productId: 'a', quantity: 2, unitPriceCents: 4990 },
        ],
      });

      // Act
      await sut.placeOrder(order);

      // Assert
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
    });
  });

  describe('happy path', () => {
    it('decrements the stock and stores the order and its items with the frozen price', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const placed = await sut.placeOrder(makeNewOrder());

      // Assert
      expect(placed).toEqual({
        orderId: ORDER_ID,
        status: 'PENDING',
        totalCents: 18970,
        currency: 'BRL',
        createdAt: expect.any(String),
      });
      expect(await availableOf('a')).toBe(8);
      expect(await availableOf('b')).toBe(0);
      expect(await database.db.select().from(orders)).toEqual([
        expect.objectContaining({ id: ORDER_ID, status: 'PENDING', totalCents: 18970, currency: 'BRL' }),
      ]);
      expect(await database.db.select().from(orderItems)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ orderId: ORDER_ID, productId: 'a', quantity: 2, unitPriceCents: 4990 }),
          expect.objectContaining({ orderId: ORDER_ID, productId: 'b', quantity: 1, unitPriceCents: 8990 }),
        ]),
      );
    });
  });
});
