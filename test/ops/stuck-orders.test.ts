import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { productStock, sellableStock } from '@/modules/inventory/index.js';
import { DrizzleOrderRepository, orders, type StuckOrder } from '@/modules/orders/index.js';

const PRODUCT = seedProduct(2);
const INITIAL_STOCK = 5;
const MAX_ATTEMPTS = 3;
const STUCK_PATH = '/devtools/ops/orders/stuck';

type StatusBody = { data: { status: string } };

describe('stuck order operations routes', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: INITIAL_STOCK }]);
  });
  afterEach(() => database.close());

  const makeSut = ({ devtools = true }: { devtools?: boolean } = {}) =>
    createTestApp({
      database,
      devtools,
      reconciliation: {
        batchSize: 20,
        settleMs: 0,
        maxAttempts: MAX_ATTEMPTS,
        retry: { baseMs: 1, maxMs: 1 },
      },
    });

  const placeOrder = async ({ client }: ReturnType<typeof makeSut>) => {
    const checkout = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 2, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    return checkout.body.data.orderId;
  };

  /** An order whose invoicing timed out and whose reconciliation spent every attempt. */
  const placeStuckOrder = async (sut: ReturnType<typeof makeSut>) => {
    const orderId = await placeOrder(sut);
    const repository = new DrizzleOrderRepository(database.db);
    await repository.claimInvoicing(orderId);
    await repository.markReconciling(orderId, 'invoice_timeout');
    await repository.scheduleReconciliation(orderId, {
      attempts: MAX_ATTEMPTS,
      delayMs: 60_000,
      reason: 'lookup_timeout',
    });
    return orderId;
  };

  const orderRow = async (orderId: string) => {
    const [row] = await database.db.select().from(orders).where(eq(orders.id, orderId));
    return row;
  };

  const stockRow = async (productId: string) => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, reserved: productStock.reserved })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row;
  };

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  describe('invalid input', () => {
    it.each([
      { case: 'FAILED without note', body: { status: 'FAILED' } },
      { case: 'FAILED with a blank note', body: { status: 'FAILED', note: '  ' } },
      { case: 'INVOICED without invoiceId', body: { status: 'INVOICED' } },
      { case: 'an unknown status', body: { status: 'PENDING', note: 'x' } },
    ])('returns 422 for $case', async ({ body }) => {
      // Arrange
      const sut = makeSut();

      // Act
      const res = await sut.client.post(`/devtools/ops/orders/${randomUUID()}/resolve`, body);

      // Assert
      expect(res.status).toBe(422);
    });
  });

  describe('business rules', () => {
    it('does not exist without devtools (production)', async () => {
      // Arrange
      const sut = makeSut({ devtools: false });

      // Act
      const res = await sut.client.get(STUCK_PATH);

      // Assert
      expect(res.status).toBe(404);
    });

    it('returns 404 ORDER_NOT_FOUND for an unknown order', async () => {
      // Arrange
      const sut = makeSut();

      // Act
      const res = await sut.client.post(`/devtools/ops/orders/${randomUUID()}/reconciliation/restart`, {});

      // Assert
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'ORDER_NOT_FOUND' });
    });

    it('returns 409 ORDER_NOT_UNCERTAIN and changes nothing for an order with a final status', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await placeStuckOrder(sut);
      await sut.client.post(`/devtools/ops/orders/${orderId}/resolve`, {
        status: 'INVOICED',
        invoiceId: 'NF-1',
      });

      // Act
      const res = await sut.client.post(`/devtools/ops/orders/${orderId}/resolve`, {
        status: 'FAILED',
        note: 'tarde demais',
      });

      // Assert
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'ORDER_NOT_UNCERTAIN' });
      expect(await orderRow(orderId)).toMatchObject({ status: 'INVOICED', invoiceId: 'NF-1' });
      // Resolved by hand as INVOICED: the reservation is released and on_hand is left to the sync.
      expect(await stockRow(PRODUCT.id)).toEqual({ onHand: INITIAL_STOCK, reserved: 0 });
    });
  });

  describe('edge cases', () => {
    it('lists only the orders that ran out of attempts', async () => {
      // Arrange
      const sut = makeSut();
      const stuck = await placeStuckOrder(sut);
      await placeOrder(sut);

      // Act
      const res = await sut.client.get<{ data: { items: StuckOrder[] } }>(STUCK_PATH);

      // Assert
      expect(res.body.data.items).toEqual([
        expect.objectContaining({
          orderId: stuck,
          status: 'RECONCILING',
          statusReason: 'lookup_timeout',
          attempts: MAX_ATTEMPTS,
        }),
      ]);
    });
  });

  describe('happy path', () => {
    it('gives a stuck order back to the job, whose next cycle invoices it', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await placeStuckOrder(sut);

      // Act
      const res = await sut.client.post(`/devtools/ops/orders/${orderId}/reconciliation/restart`, {});
      await sut.useCases.reconcileOrders.runOnce();

      // Assert
      expect(res.status).toBe(200);
      const status = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('INVOICED');
    });

    it('resolves a stuck order as FAILED: stock returned, manual reason and the note in the log', async () => {
      // Arrange
      const sut = makeSut();
      const orderId = await placeStuckOrder(sut);

      // Act
      const res = await sut.client.post(`/devtools/ops/orders/${orderId}/resolve`, {
        status: 'FAILED',
        note: 'ERP confirmou que não emitiu a nota',
      });

      // Assert
      expect(res.status).toBe(200);
      expect(await orderRow(orderId)).toMatchObject({ status: 'FAILED', statusReason: 'manual' });
      expect(await availableOf(PRODUCT.id)).toBe(INITIAL_STOCK);
      expect(sut.lines).toContainEqual(
        expect.objectContaining({
          event: 'ops.action',
          action: 'order.resolve_failed',
          targetId: orderId,
          note: 'ERP confirmou que não emitiu a nota',
        }),
      );
    });
  });
});
