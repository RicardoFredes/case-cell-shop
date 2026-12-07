import { randomUUID } from 'node:crypto';
import { createPostgresTestDatabase, createTestDatabase } from '@test/helpers/database.js';
import { makeErpProduct } from '@test/helpers/erp-product.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { FakeErpService } from '@/infra/erp/index.js';
import {
  DrizzleStockRepository,
  productStock,
  SyncProductsUseCase,
  seedStock,
} from '@/modules/inventory/index.js';
import { DrizzleOrderRepository, orders } from '@/modules/orders/index.js';

const PRODUCT_ID = 'a';
const UNIT_PRICE_CENTS = 1000;
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';

/**
 * PGlite serves one connection at a time, so there the test proves the rule. Real concurrency is proven
 * on PostgreSQL (`TEST_DATABASE_URL`).
 */
const backends = [
  { name: 'PGlite', url: undefined },
  ...(process.env.TEST_DATABASE_URL ? [{ name: 'PostgreSQL', url: process.env.TEST_DATABASE_URL }] : []),
];

describe.each(backends)('stock mirror under concurrency ($name)', ({ url }) => {
  let database: Database;

  beforeEach(async () => {
    // A fresh database per test on PostgreSQL: other test files run in parallel on the same server.
    database = url ? await createPostgresTestDatabase(url, { poolMax: 20 }) : await createTestDatabase();
  });
  afterEach(() => database.close());

  const makeSut = () => ({
    orderRepository: new DrizzleOrderRepository(database.db),
    mirror: new DrizzleStockRepository(database.db),
  });

  const seedOnHand = (onHand: number) =>
    seedStock(database, [
      { productId: PRODUCT_ID, onHand, unitPriceCents: UNIT_PRICE_CENTS, erpUpdatedAt: T0 },
    ]);

  const placeOrder = async (orderRepository: DrizzleOrderRepository, quantity = 1) => {
    const orderId = randomUUID();
    await orderRepository.placeOrder({
      orderId,
      idempotencyKey: randomUUID(),
      requestHash: 'hash',
      totalCents: quantity * UNIT_PRICE_CENTS,
      currency: 'BRL',
      items: [{ productId: PRODUCT_ID, quantity, unitPriceCents: UNIT_PRICE_CENTS }],
      correlationId: 'corr',
    });
    return orderId;
  };

  /** An order the worker already claimed: both the worker and the reconciliation may settle it. */
  const placeClaimedOrder = async (orderRepository: DrizzleOrderRepository, quantity = 1) => {
    const orderId = await placeOrder(orderRepository, quantity);
    await orderRepository.claimInvoicing(orderId);
    return orderId;
  };

  const stockRow = async () => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, reserved: productStock.reserved })
      .from(productStock)
      .where(eq(productStock.productId, PRODUCT_ID));
    if (!row) throw new Error('esperava a linha do produto no espelho');
    return row;
  };

  describe('sync against checkout', () => {
    it('never reserves beyond the stock on hand while a sync lowers it under 50 simultaneous checkouts', async () => {
      // Arrange
      await seedOnHand(10);
      const { orderRepository, mirror } = makeSut();
      const lowered = makeErpProduct({
        id: PRODUCT_ID,
        stockOnHand: 5,
        priceCents: UNIT_PRICE_CENTS,
        updatedAt: T1,
      });

      // Act
      const checkouts = Array.from({ length: 50 }, () => placeOrder(orderRepository));
      const [applied] = await Promise.all([
        mirror.applyErpProducts([lowered]),
        Promise.allSettled(checkouts),
      ]);

      // Assert: every accepted order holds a reservation, and whatever was reserved above the new stock
      // was reported by the sync that lowered it.
      const placed = await database.db.select({ id: orders.id }).from(orders);
      const { onHand, reserved } = await stockRow();
      expect(onHand).toBe(5);
      expect(reserved).toBe(placed.length);
      expect(reserved).toBeLessThanOrEqual(10);
      expect(applied.oversold).toEqual(reserved > onHand ? [PRODUCT_ID] : []);
    });
  });

  describe('outcomes of the same order', () => {
    it('settles the reservation once when the worker and the reconciliation invoice the same order', async () => {
      // Arrange
      await seedOnHand(5);
      const { orderRepository } = makeSut();
      const orderId = await placeClaimedOrder(orderRepository, 2);

      // Act
      const [byWorker, byReconciliation] = await Promise.all([
        orderRepository.markInvoiced(orderId, 'nf-1'),
        orderRepository.resolveInvoiced(orderId, 'nf-1'),
      ]);

      // Assert: the worker lowers on_hand, the reconciliation leaves it to the sync.
      expect([byWorker, byReconciliation].sort()).toEqual([false, true]);
      expect(await stockRow()).toEqual({ onHand: byWorker ? 3 : 5, reserved: 0 });
    });

    it('settles the reservation once when the worker fails the order the reconciliation invoices', async () => {
      // Arrange
      await seedOnHand(5);
      const { orderRepository } = makeSut();
      const orderId = await placeClaimedOrder(orderRepository, 2);

      // Act
      const results = await Promise.all([
        orderRepository.markFailed(orderId, 'erp_rejected'),
        orderRepository.resolveInvoiced(orderId, 'nf-1'),
      ]);

      // Assert
      expect(results.sort()).toEqual([false, true]);
      expect(await stockRow()).toEqual({ onHand: 5, reserved: 0 });
    });
  });

  describe('outcomes of many orders of the same product', () => {
    it('ends with no reservation and on_hand lowered only by the invoiced orders', async () => {
      // Arrange
      await seedOnHand(10);
      const { orderRepository } = makeSut();
      const orderIds: string[] = [];
      for (let i = 0; i < 10; i++) orderIds.push(await placeClaimedOrder(orderRepository));
      const invoiced = orderIds.slice(0, 6);
      const failed = orderIds.slice(6);

      // Act
      const results = await Promise.all([
        ...invoiced.map((orderId) => orderRepository.markInvoiced(orderId, `nf-${orderId}`)),
        ...failed.map((orderId) => orderRepository.markFailed(orderId, 'erp_rejected')),
      ]);

      // Assert
      expect(results).toEqual(orderIds.map(() => true));
      expect(await stockRow()).toEqual({ onHand: 4, reserved: 0 });
    });
  });

  describe('sync writing a read older than an invoice', () => {
    /** Runs between the page read from the ERP and the write to the mirror. */
    class StaleReadErp extends FakeErpService {
      afterRead: () => Promise<void> = async () => {};

      override async listProductsUpdatedSince(
        ...args: Parameters<FakeErpService['listProductsUpdatedSince']>
      ) {
        const page = await super.listProductsUpdatedSince(...args);
        await this.afterRead();
        return page;
      }
    }

    const makeSyncSut = () => {
      const { logger } = createTestLogger();
      // A clock that always moves: every change in the ERP gets a newer `updatedAt`.
      let tick = Date.parse(T0);
      const erp = new StaleReadErp([makeErpProduct({ id: PRODUCT_ID, stockOnHand: 5, updatedAt: T0 })], {
        now: () => {
          tick += 1000;
          return new Date(tick);
        },
      });
      const repositories = makeSut();
      const sync = new SyncProductsUseCase({
        erp,
        mirror: repositories.mirror,
        logger,
        timeoutMs: 1_000,
        batchSize: 100,
        maxPages: 20,
        overlapMs: 60_000,
        outageToleranceMs: 900_000,
      });
      return { ...repositories, erp, sync };
    };

    it('goes back to the ERP stock on the next cycle', async () => {
      // Arrange: the cycle reads the product, then the ERP invoices and the worker lowers the mirror
      // before the cycle writes what it read.
      const { orderRepository, erp, sync } = makeSyncSut();
      await sync.runOnce();
      const orderId = await placeClaimedOrder(orderRepository, 2);
      erp.afterRead = async () => {
        erp.afterRead = async () => {};
        const { invoiceId } = await erp.createInvoice({
          orderId,
          items: [{ productId: PRODUCT_ID, quantity: 2, unitPriceCents: 4990 }],
          totalCents: 9980,
          currency: 'BRL',
        });
        await orderRepository.markInvoiced(orderId, invoiceId);
      };
      await sync.runOnce();

      // Act
      await sync.runOnce();

      // Assert
      expect(await stockRow()).toEqual({ onHand: 3, reserved: 0 });
    });
  });
});
